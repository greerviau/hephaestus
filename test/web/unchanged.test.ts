import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { UNCHANGED_SCRIPT } from "../../src/web/unchanged.js";

const WHY = "Nothing to save: this is the same as version 1.";

interface Field {
  name: string;
  type: string;
  value: string;
  defaultValue: string;
  checked: boolean;
  defaultChecked: boolean;
  disabled: boolean;
  required?: boolean;
  options?: { value: string; selected: boolean; defaultSelected: boolean }[];
  labels?: { textContent: string }[];
  attributes?: Record<string, string>;
  getAttribute?: (name: string) => string | null;
}

/** The status line a save bar holds, which the script fills with what is unsaved. */
class FakeStatus {
  textContent = "";
}

class FakeButton {
  disabled = false;
  readonly attributes = new Map<string, string>();
  form: FakeForm | null = null;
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
}

class FakeForm {
  readonly listeners: Record<string, (() => void)[]> = {};
  status: FakeStatus | null = null;
  constructor(readonly elements: Field[]) {}
  querySelector(selector: string): FakeStatus | null {
    return selector === "[data-unsaved]" ? this.status : null;
  }
  addEventListener(type: string, listener: () => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  fire(type: string): void {
    for (const listener of this.listeners[type] ?? []) listener();
  }
}

function text(name: string, value: string): Field {
  return {
    name,
    type: "text",
    value,
    defaultValue: value,
    checked: false,
    defaultChecked: false,
    disabled: false,
  };
}

function box(name: string, checked: boolean): Field {
  return { ...text(name, "on"), type: "checkbox", checked, defaultChecked: checked };
}

function labelled(field: Field, label: string): Field {
  return { ...field, labels: [{ textContent: label }] };
}

function boot(
  fields: Field[],
  options: { title?: string; marked?: boolean; status?: FakeStatus } = {},
) {
  const form = new FakeForm(fields);
  form.status = options.status ?? null;
  const timers: (() => void)[] = [];
  const button = new FakeButton();
  button.form = form;
  if (options.marked !== false) {
    button.setAttribute("data-unchanged", WHY);
    button.setAttribute("data-unchanged-ignore", "deploy message");
  }
  if (options.title !== undefined) button.setAttribute("title", options.title);
  const windowListeners: Record<string, ((event: unknown) => void)[]> = {};
  const documentListeners: Record<string, (() => void)[]> = {};
  const page = { buttons: [button] };
  const context = {
    document: {
      querySelectorAll: (selector: string) =>
        selector === "button[data-unchanged]"
          ? page.buttons.filter((each) => each.hasAttribute("data-unchanged"))
          : [],
      addEventListener: (type: string, listener: () => void) => {
        (documentListeners[type] ??= []).push(listener);
      },
    },
    window: {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        (windowListeners[type] ??= []).push(listener);
      },
    },
    setTimeout: (run: () => void) => {
      timers.push(run);
    },
  };
  runInNewContext(UNCHANGED_SCRIPT, context);
  const pageshow = (persisted: boolean): void => {
    for (const listener of windowListeners.pageshow ?? []) listener({ persisted });
  };
  /** Puts new buttons in the page, as the live refresh does, and tells the page it swapped. */
  const swap = (buttons: FakeButton[]): void => {
    page.buttons = buttons;
    for (const listener of documentListeners["hephaestus:live-swap"] ?? []) listener();
  };
  const flush = (): void => {
    for (const run of timers.splice(0)) run();
  };
  return { form, button, pageshow, swap, flush };
}

describe("the script that turns a save button off until something changes", () => {
  it("turns the button off, with the reason as its tooltip, while the form is as the page loaded it", () => {
    const { button } = boot([text("limits.threads", "4")]);

    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toBe(WHY);
  });

  it("turns it on once a field changes, and off again when the change is undone", () => {
    const threads = text("limits.threads", "4");
    const { form, button } = boot([threads]);

    threads.value = "6";
    form.fire("input");
    expect(button.disabled).toBe(false);
    expect(button.hasAttribute("title")).toBe(false);

    threads.value = "4";
    form.fire("input");
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toBe(WHY);
  });

  it("counts a ticked or unticked box and a changed choice as a change", () => {
    const on = box("cron.improver.nightly.on", true);
    const select: Field = {
      ...text("provider", "claude"),
      type: "select-one",
      options: [
        { value: "claude", selected: true, defaultSelected: true },
        { value: "codex", selected: false, defaultSelected: false },
      ],
    };
    const { form, button } = boot([on, select]);

    on.checked = false;
    form.fire("change");
    expect(button.disabled).toBe(false);

    on.checked = true;
    select.options = [
      { value: "claude", selected: false, defaultSelected: true },
      { value: "codex", selected: true, defaultSelected: false },
    ];
    select.value = "codex";
    form.fire("change");
    expect(button.disabled).toBe(false);
  });

  it("does not count Deploy now or the message as a change to the config", () => {
    const deploy = box("deploy", true);
    const message = text("message", "");
    const { form, button } = boot([text("text", "Lead."), deploy, message]);

    deploy.checked = false;
    message.value = "Why";
    form.fire("input");

    expect(button.disabled).toBe(true);
  });

  it("compares with the values the page was rendered with, not ones the browser restored", () => {
    const threads = text("limits.threads", "4");
    threads.value = "6";

    const { button } = boot([threads]);

    expect(button.disabled).toBe(false);
  });

  it("checks again when the browser brings the page back from its cache", () => {
    const threads = text("limits.threads", "4");
    const { button, pageshow } = boot([threads]);

    threads.value = "6";
    pageshow(true);

    expect(button.disabled).toBe(false);
  });

  it("gives back a title the button had of its own", () => {
    const threads = text("limits.threads", "4");
    const { form, button } = boot([threads], { title: "Saves a version" });

    expect(button.getAttribute("title")).toBe(WHY);
    threads.value = "6";
    form.fire("input");
    expect(button.getAttribute("title")).toBe("Saves a version");
  });

  it("leaves alone a button that is not marked", () => {
    const { button } = boot([text("limits.threads", "4")], { marked: false });

    expect(button.disabled).toBe(false);
  });

  it("keeps the button off while a required field is blank, even once it differs", () => {
    const branch = { ...text("branch", "main"), required: true };
    const { form, button } = boot([branch]);

    branch.value = "   ";
    form.fire("input");
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toMatch(/required/);

    branch.value = "try-fix";
    form.fire("input");
    expect(button.disabled).toBe(false);
  });

  it("watches the buttons a live refresh swaps in, and only once each", () => {
    const { button, swap } = boot([text("limits.threads", "4")]);
    const threads = text("limits.threads", "6");
    const swapped = new FakeButton();
    swapped.form = new FakeForm([threads]);
    swapped.setAttribute("data-unchanged", WHY);

    swap([swapped]);
    expect(swapped.disabled).toBe(true);
    swap([swapped]);

    threads.value = "8";
    swapped.form.fire("input");
    expect(swapped.disabled).toBe(false);
    expect(swapped.form.listeners.input).toHaveLength(1);
    expect(button.form?.listeners.input).toHaveLength(1);
  });

  it("says how many changes are unsaved and names them by their labels, once each", () => {
    const threads = labelled(text("limits.threads", "4"), "Threads in total");
    const research = [
      labelled({ ...box("research.access", true), type: "radio", value: "off" }, "Off"),
      labelled({ ...box("research.access", false), type: "radio", value: "open" }, "Open"),
    ];
    research.forEach((field) => {
      field.attributes = { "data-label": "Research mode" };
      field.getAttribute = (name) => field.attributes?.[name] ?? null;
    });
    const status = new FakeStatus();
    const { form } = boot([threads, ...research], { status });

    expect(status.textContent).toBe("");

    threads.value = "6";
    form.fire("input");
    expect(status.textContent).toBe("1 unsaved change: Threads in total");

    research.forEach((field) => {
      field.checked = field.value === "open";
    });
    form.fire("change");
    expect(status.textContent).toBe("2 unsaved changes: Threads in total, Research mode");
  });

  it("checks again once Discard has put the form back", () => {
    const threads = labelled(text("limits.threads", "4"), "Threads in total");
    const status = new FakeStatus();
    const { form, button, flush } = boot([threads], { status });
    threads.value = "6";
    form.fire("input");

    threads.value = "4";
    form.fire("reset");
    flush();

    expect(status.textContent).toBe("");
    expect(button.disabled).toBe(true);
  });
});
