import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { TRIAGE_SCRIPT } from "../../src/web/triage.js";

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
  type: string;
  target: El;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  submitter?: El;
  defaultPrevented: boolean;
  preventDefault(): void;
}

class El {
  id = "";
  checked = false;
  hidden = false;
  textContent = "";
  value = "";
  type = "";
  href = "";
  isContentEditable = false;
  submitted = 0;
  /** How many boxes the element draws; none when it or a parent is not displayed. */
  rects = 1;
  readonly attributes = new Map<string, string>();

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  closest(selector: string): El | null {
    return matches(this, selector) ? this : null;
  }
  getClientRects(): unknown[] {
    return Array.from({ length: this.rects });
  }
  requestSubmit(): void {
    this.submitted += 1;
  }
}

/** Matches the one form of selector the script uses: an optional tag and one attribute. */
function matches(element: El, selector: string): boolean {
  const parsed = /^([a-z]*)\[([a-z-]+)\]$/.exec(selector);
  if (parsed === null) throw new Error(`unexpected selector ${selector}`);
  const [, tag, attribute] = parsed as unknown as [string, string, string];
  return (tag === "" || element.tagName === tag.toUpperCase()) && element.hasAttribute(attribute);
}

class Page {
  readonly elements: El[] = [];
  readonly listeners: Record<string, Listener[]> = {};
  readonly storage = new Map<string, string>();
  readonly visited: string[] = [];
  storageFails = false;

  add(tagName: string, attributes: Record<string, string> = {}, fields: Partial<El> = {}): El {
    const element = new El(tagName.toUpperCase());
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    Object.assign(element, fields);
    this.elements.push(element);
    return element;
  }

  run(): void {
    const storage = {
      getItem: (key: string): string | null => {
        if (this.storageFails) throw new Error("blocked");
        return this.storage.get(key) ?? null;
      },
      setItem: (key: string, value: string): void => {
        if (this.storageFails) throw new Error("blocked");
        this.storage.set(key, value);
      },
    };
    const document = {
      querySelector: (selector: string) =>
        this.elements.find((element) => matches(element, selector)) ?? null,
      querySelectorAll: (selector: string) =>
        this.elements.filter((element) => matches(element, selector)),
      getElementById: (id: string) => this.elements.find((element) => element.id === id) ?? null,
      addEventListener: (type: string, listener: Listener) => {
        (this.listeners[type] ??= []).push(listener);
      },
    };
    runInNewContext(TRIAGE_SCRIPT, {
      document,
      sessionStorage: storage,
      location: { assign: (href: string) => this.visited.push(href) },
      JSON,
      Array,
    });
  }

  fire(type: string, target: El, fields: Partial<FakeEvent> = {}): FakeEvent {
    const event: FakeEvent = {
      type,
      target,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...fields,
    };
    for (const listener of this.listeners[type] ?? []) listener(event);
    return event;
  }

  key(key: string, target: El = this.body, fields: Partial<FakeEvent> = {}): FakeEvent {
    return this.fire("keydown", target, { key, ...fields });
  }

  readonly body = new El("BODY");
}

/** A Triage page with three issues and the second one open. */
function triagePage(): {
  page: Page;
  boxes: El[];
  count: El;
  bulk: El;
  idle: El;
  labels: El[];
  everything: El;
  admit: El;
  picks: El;
} {
  const page = new Page();
  page.add("div", { "data-triage": "" });
  const everything = page.add("input", {}, { id: "triage-all", type: "checkbox" });
  const count = page.add("span", { "data-triage-count": "" }, { textContent: "3 shown" });
  const bulk = page.add("span", { "data-triage-bulk": "" });
  const idle = page.add("form", { "data-triage-idle": "" });
  const labels = [
    page.add("button", { "data-triage-label": "Admit" }, { textContent: "Admit selected" }),
    page.add("button", { "data-triage-label": "Reject" }, { textContent: "Reject selected" }),
  ];
  const picks = page.add("form", { "data-triage-clears": "", method: "post" });
  const boxes: El[] = [];
  for (const [index, number] of [42, 43, 44].entries()) {
    const value = `octo/app#${String(number)}`;
    boxes.push(page.add("input", { "data-triage-pick": "" }, { type: "checkbox", value }));
    page.add(
      "a",
      { "data-triage-row": value, ...(index === 1 ? { "aria-current": "true" } : {}) },
      { href: `/triage?issue=${encodeURIComponent(value)}` },
    );
  }
  const admit = page.add("form", { "data-triage-admit": "" });
  page.add("a", { "data-triage-reject": "" }, { href: "/triage?issue=x&reject=1" });
  return { page, boxes, count, bulk, idle, labels, everything, admit, picks };
}

describe("Triage keys", () => {
  it("moves to the next and previous issue with j and k", () => {
    const { page } = triagePage();
    page.run();

    expect(page.key("j").defaultPrevented).toBe(true);
    page.key("k");

    expect(page.visited).toEqual([
      `/triage?issue=${encodeURIComponent("octo/app#44")}`,
      `/triage?issue=${encodeURIComponent("octo/app#42")}`,
    ]);
  });

  it("selects the open issue with x, and admits or rejects it with a and r", () => {
    const { page, boxes, admit } = triagePage();
    page.run();

    page.key("x");
    expect(boxes.map((box) => box.checked)).toEqual([false, true, false]);
    page.key("x");
    expect(boxes[1]?.checked).toBe(false);

    page.key("a");
    expect(admit.submitted).toBe(1);
    page.key("r");
    expect(page.visited).toEqual(["/triage?issue=x&reject=1"]);
  });

  it("does nothing while focus is in a text field or a modifier is held", () => {
    const { page, admit } = triagePage();
    page.run();
    const reason = page.add("textarea");
    const search = page.add("input", {}, { type: "text" });
    const sort = page.add("select");

    for (const target of [reason, search, sort]) {
      for (const key of ["j", "k", "x", "a", "r"]) {
        expect(page.key(key, target).defaultPrevented).toBe(false);
      }
    }
    page.key("a", page.body, { metaKey: true });
    page.key("j", page.body, { ctrlKey: true });

    expect(admit.submitted).toBe(0);
    expect(page.visited).toEqual([]);
  });

  it("does not admit or reject an issue whose pane is hidden, as on a phone showing the list", () => {
    const { page, admit } = triagePage();
    admit.rects = 0;
    for (const element of page.elements) {
      if (element.hasAttribute("data-triage-reject")) element.rects = 0;
    }
    page.run();

    expect(page.key("a").defaultPrevented).toBe(false);
    expect(page.key("r").defaultPrevented).toBe(false);
    expect(admit.submitted).toBe(0);
    expect(page.visited).toEqual([]);
  });

  it("does nothing for a key on a page without an open issue to act on", () => {
    const page = new Page();
    page.add("div", { "data-triage": "" });
    page.run();

    for (const key of ["j", "k", "x", "a", "r"]) {
      expect(page.key(key).defaultPrevented).toBe(false);
    }
    expect(page.visited).toEqual([]);
  });
});

describe("Triage selection", () => {
  it("counts the selection and shows the bulk buttons only while something is selected", () => {
    const { page, boxes, count, bulk, idle, labels } = triagePage();
    page.run();
    expect(bulk.hidden).toBe(true);
    expect(count.textContent).toBe("3 shown");

    const [first, , third] = boxes as [El, El, El];
    first.checked = true;
    page.fire("change", first);
    third.checked = true;
    page.fire("change", third);

    expect(count.textContent).toBe("2 selected");
    expect(bulk.hidden).toBe(false);
    expect(idle.hidden).toBe(true);
    expect(labels.map((label) => label.textContent)).toEqual(["Admit 2", "Reject 2"]);
  });

  it("selects every issue shown, and clears them", () => {
    const { page, boxes, everything } = triagePage();
    const clear = page.add("button", { "data-triage-clear": "" });
    page.run();

    everything.checked = true;
    page.fire("change", everything);
    expect(boxes.every((box) => box.checked)).toBe(true);

    page.fire("click", clear);
    expect(boxes.some((box) => box.checked)).toBe(false);
    expect(everything.checked).toBe(false);
  });

  it("keeps the selection across a move to another issue, and drops it once acted on", () => {
    const first = triagePage();
    first.page.run();
    first.page.key("x");

    // The next page load, after j, starts from the same session.
    const second = triagePage();
    for (const [key, value] of first.page.storage) second.page.storage.set(key, value);
    second.page.run();
    expect(second.boxes.map((box) => box.checked)).toEqual([false, true, false]);
    expect(second.count.textContent).toBe("1 selected");

    // Reject for the selection only opens the reason form, so the selection stays.
    const reject = second.page.add("button", { "data-triage-keep": "" });
    second.page.fire("submit", second.picks, { submitter: reject });
    expect([...second.page.storage.values()]).toEqual(['["octo/app#43"]']);

    second.page.fire("submit", second.picks);
    expect([...second.page.storage.values()]).toEqual(["[]"]);
  });

  it("works without session storage, for the page it is on", () => {
    const { page, boxes, count } = triagePage();
    page.storageFails = true;
    page.run();

    page.key("x");

    expect(boxes[1]?.checked).toBe(true);
    expect(count.textContent).toBe("1 selected");
  });

  it("puts the selection back after a live refresh swaps the list in", () => {
    const { page, boxes } = triagePage();
    page.run();
    page.key("x");

    (boxes[1] as El).checked = false;
    page.fire("hephaestus:live-swap", page.body);

    expect(boxes[1]?.checked).toBe(true);
  });
});
