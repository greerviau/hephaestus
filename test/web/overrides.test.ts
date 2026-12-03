import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { OVERRIDES_SCRIPT } from "../../src/web/overrides.js";

type Listener = () => void;

class Node {
  hidden = false;
  readonly attributes = new Map<string, string>();
  readonly listeners: Record<string, Listener[]> = {};
  constructor(readonly children: Node[] = []) {}
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, listener: Listener): void {
    (this.listeners[type] ??= []).push(listener);
  }
  fire(type: string): void {
    for (const listener of this.listeners[type] ?? []) listener();
  }
}

class Input extends Node {
  value: string;
  focused = false;
  constructor(value: string) {
    super();
    this.value = value;
  }
  focus(): void {
    this.focused = true;
  }
}

class Row extends Node {
  constructor(
    readonly id: string,
    readonly title: string,
    readonly inputs: Input[],
    readonly remove: Node,
    unset: boolean,
  ) {
    super();
    if (unset) this.setAttribute("data-unset", "");
  }
  querySelectorAll(selector: string): Input[] {
    return selector === "input" ? this.inputs : [];
  }
  querySelector(selector: string): { textContent: string } | Input | Node | null {
    if (selector === ".title") return { textContent: this.title };
    if (selector === "button[data-remove-override]") return this.remove;
    if (selector === "input") return this.inputs[0] ?? null;
    return null;
  }
}

class Option {
  constructor(
    public value: string,
    public textContent: string,
  ) {}
}

class Select extends Node {
  value = "";
  options: Option[];
  inputs = 0;
  form = {
    dispatchEvent: () => {
      this.inputs += 1;
      return true;
    },
  };
  constructor(options: Option[]) {
    super();
    this.options = options;
  }
  get selectedIndex(): number {
    return this.options.findIndex((option) => option.value === this.value);
  }
  remove(index: number): void {
    this.options.splice(index, 1);
  }
  appendChild(option: Option): void {
    this.options.push(option);
  }
}

function boot() {
  const team = new Row(
    "override-accounts-team",
    "Claude account team",
    [new Input("30"), new Input("")],
    new Node(),
    false,
  );
  const worker = new Row(
    "override-workers-w1",
    "w1 (Both)",
    [new Input(""), new Input("")],
    new Node(),
    true,
  );
  const rows = [team, worker];
  for (const row of rows) row.remove.hidden = true;
  const select = new Select([
    new Option("", "Add an override for..."),
    new Option(worker.id, worker.title),
  ]);
  select.hidden = true;
  const context = {
    document: {
      querySelector: (selector: string) =>
        selector === "select[data-add-override]" ? select : null,
      querySelectorAll: (selector: string) => {
        if (selector === "tr[data-unset]")
          return rows.filter((row) => row.hasAttribute("data-unset"));
        if (selector === "tr[id^=override-]") return rows;
        return [];
      },
      getElementById: (id: string) => rows.find((row) => row.id === id) ?? null,
      createElement: () => new Option("", ""),
    },
    Event: class {
      constructor(readonly type: string) {}
    },
  };
  runInNewContext(OVERRIDES_SCRIPT, context);
  return { team, worker, select };
}

describe("the script that lists only the reserve overrides that are set", () => {
  it("hides the rows that are not set and shows the select and each Remove", () => {
    const { team, worker, select } = boot();

    expect(worker.hidden).toBe(true);
    expect(team.hidden).toBe(false);
    expect(select.hidden).toBe(false);
    expect(team.remove.hidden).toBe(false);
  });

  it("shows the row the select picks, takes it out of the select, and puts the cursor in it", () => {
    const { worker, select } = boot();

    select.value = worker.id;
    select.fire("change");

    expect(worker.hidden).toBe(false);
    expect(worker.hasAttribute("data-unset")).toBe(false);
    expect(select.options.map((option) => option.value)).toEqual([""]);
    expect(select.value).toBe("");
    expect(worker.inputs[0]?.focused).toBe(true);
  });

  it("clears and hides a removed row, offers it again, and tells the form it changed", () => {
    const { team, select } = boot();

    team.remove.fire("click");

    expect(team.inputs.map((input) => input.value)).toEqual(["", ""]);
    expect(team.hidden).toBe(true);
    expect(select.options.at(-1)).toMatchObject({
      value: team.id,
      textContent: "Claude account team",
    });
    expect(select.inputs).toBe(1);
  });
});

class Choice extends Node {
  value: string;
  changes = 0;
  constructor(value: string) {
    super();
    this.value = value;
  }
  focus(): void {
    this.setAttribute("focused", "");
  }
  dispatchEvent(): boolean {
    this.changes += 1;
    return true;
  }
}

class Backup extends Node {
  constructor(
    readonly id: string,
    readonly selects: Choice[],
    readonly remove: Node,
    unset: boolean,
  ) {
    super();
    this.setAttribute("data-backup", "");
    this.setAttribute("data-adder", `add-${id}`);
    if (unset) this.setAttribute("data-unset", "");
  }
  querySelectorAll(selector: string): Choice[] {
    return selector === "select" ? this.selects : [];
  }
  querySelector(selector: string): Choice | Node | null {
    if (selector === "button[data-remove-override]") return this.remove;
    if (selector === "select") return this.selects[0] ?? null;
    return null;
  }
}

function bootBackups() {
  const set = new Backup(
    "backup-claude",
    [new Choice("codex"), new Choice("gpt-6.2-sol")],
    new Node(),
    false,
  );
  const unset = new Backup("backup-codex", [new Choice(""), new Choice("")], new Node(), true);
  const adders = [new Node(), new Node()];
  const add = new Node();
  add.setAttribute("data-add-row", unset.id);
  for (const node of [...adders, set.remove, unset.remove]) node.hidden = true;
  const byId: Record<string, Node> = {
    [set.id]: set,
    [unset.id]: unset,
    [`add-${set.id}`]: adders[0] ?? new Node(),
    [`add-${unset.id}`]: adders[1] ?? new Node(),
  };
  const context = {
    document: {
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (selector === "[data-backup]") return [set, unset];
        if (selector === "button[data-add-row]") return [add];
        if (selector === "tr[data-unset]" || selector === "tr[id^=override-]") return [];
        return [];
      },
      getElementById: (id: string) => byId[id] ?? null,
    },
    Event: class {
      constructor(readonly type: string) {}
    },
  };
  runInNewContext(OVERRIDES_SCRIPT, context);
  return { set, unset, adders, add };
}

describe("the script that hides a coding job's backup until one is added", () => {
  it("hides an unset backup and shows its Add row, and shows Remove on each backup", () => {
    const { set, unset, adders } = bootBackups();

    expect(unset.hidden).toBe(true);
    expect(adders[1]?.hidden).toBe(false);
    expect(set.hidden).toBe(false);
    expect(adders[0]?.hidden).toBe(true);
    expect(set.remove.hidden).toBe(false);
  });

  it("shows the backup row when Add is clicked, and puts the cursor in its provider", () => {
    const { unset, adders, add } = bootBackups();

    add.fire("click");

    expect(unset.hidden).toBe(false);
    expect(unset.hasAttribute("data-unset")).toBe(false);
    expect(adders[1]?.hidden).toBe(true);
    expect(unset.selects[0]?.hasAttribute("focused")).toBe(true);
  });

  it("sets a removed backup to None, tells its row, hides it, and offers Add again", () => {
    const { set, adders } = bootBackups();

    set.remove.fire("click");

    expect(set.selects.map((select) => select.value)).toEqual(["", ""]);
    expect(set.selects[0]?.changes).toBe(1);
    expect(set.hidden).toBe(true);
    expect(adders[0]?.hidden).toBe(false);
  });
});
