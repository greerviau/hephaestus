import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { LIGHTBOX_SCRIPT, LIGHTBOX_SCRIPT_PATH } from "../../src/web/lightbox.js";

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
  target: El;
  key?: string;
  button?: number;
  ctrlKey?: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

class El {
  className = "";
  textContent = "";
  hidden = false;
  complete = true;
  naturalWidth = 1280;
  naturalHeight = 800;
  popoverOpen = false;
  parent: El | null = null;
  readonly children: El[] = [];
  readonly attributes: Record<string, string> = {};
  readonly listeners: Record<string, Listener[]> = {};

  constructor(
    readonly tag: string,
    private readonly page: Page,
    withPopovers = true,
  ) {
    if (!withPopovers) Object.assign(this, { showPopover: undefined });
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
  appendChild(child: El): void {
    child.parent = this;
    this.children.push(child);
  }
  addEventListener(type: string, listener: Listener): void {
    (this.listeners[type] ??= []).push(listener);
  }
  querySelector(selector: string): El | null {
    if (selector !== "img") throw new Error(`unexpected selector ${selector}`);
    return this.children.find((child) => child.tag === "img") ?? null;
  }
  closest(selector: string): El | null {
    if (selector !== "a[data-shot]") throw new Error(`unexpected selector ${selector}`);
    if (this.tag === "a" && "data-shot" in this.attributes) return this;
    return this.parent === null ? null : this.parent.closest(selector);
  }
  focus(): void {
    this.page.focused = this;
  }
  showPopover(): void {
    this.popoverOpen = true;
  }
  hidePopover(): void {
    this.popoverOpen = false;
  }
}

interface Page {
  focused: El | null;
}

interface Shot {
  title: string;
  label?: "before" | "after";
  /** The host could not fetch it, so the tile shows the placeholder. */
  unavailable?: boolean;
  /** A lazy thumbnail below the fold that the browser has not started loading. */
  offscreen?: boolean;
}

function boot(shots: Shot[], options: { popovers?: boolean } = {}) {
  const page: Page = { focused: null };
  const body = new El("body", page, options.popovers ?? true);
  const listeners: Record<string, Listener[]> = {};
  const fetches: string[] = [];
  const unavailable = new Set<string>();
  let tiles: El[] = [];

  const make = (shot: Shot): El => {
    const href = `/work/1/evidence/${shot.title.replace(/\W/g, "")}`;
    const tile = new El("a", page);
    tile.setAttribute("href", href);
    tile.setAttribute("data-shot", "");
    tile.setAttribute("data-title", shot.title);
    if (shot.label !== undefined) tile.setAttribute("data-label", shot.label);
    const img = new El("img", page);
    if (shot.offscreen === true) {
      img.complete = false;
      img.naturalWidth = 0;
      img.naturalHeight = 0;
    }
    if (shot.unavailable === true) unavailable.add(href);
    tile.appendChild(img);
    return tile;
  };
  tiles = shots.map(make);

  const event = (target: El, extra: Partial<FakeEvent> = {}): FakeEvent => ({
    target,
    button: 0,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...extra,
  });
  const fire = (type: string, target: El, extra: Partial<FakeEvent> = {}): FakeEvent => {
    const sent = event(target, extra);
    for (let at: El | null = target; at !== null; at = at.parent) {
      for (const listener of at.listeners[type] ?? []) listener(sent);
    }
    for (const listener of listeners[type] ?? []) listener(sent);
    return sent;
  };

  runInNewContext(LIGHTBOX_SCRIPT, {
    document: {
      body,
      createElement: (tag: string) => new El(tag, page),
      querySelectorAll: (selector: string) => (selector === "a[data-shot]" ? [...tiles] : []),
      addEventListener: (type: string, listener: Listener) => {
        (listeners[type] ??= []).push(listener);
      },
    },
    fetch: (url: string) => {
      fetches.push(url);
      return Promise.resolve({
        headers: {
          get: (name: string) =>
            name === "x-evidence" && unavailable.has(url) ? "unavailable" : null,
        },
      });
    },
    Promise,
  });

  const find = (className: string): El => {
    const walk = (node: El): El | undefined =>
      node.className.split(" ").includes(className)
        ? node
        : node.children.map(walk).find((found) => found !== undefined);
    const found = walk(body);
    if (found === undefined) throw new Error(`no .${className}`);
    return found;
  };
  const tile = (title: string): El => {
    const found = tiles.find((t) => t.getAttribute("data-title") === title);
    if (found === undefined) throw new Error(`no tile ${title}`);
    return found;
  };

  return {
    page,
    fetches,
    tile,
    find,
    get box(): El | undefined {
      return body.children.find((child) => child.className === "lightbox");
    },
    /** A click on the tile's thumbnail, as the owner makes it. */
    clickTile: (title: string, extra: Partial<FakeEvent> = {}) =>
      fire("click", tile(title).children[0] ?? tile(title), extra),
    click: (target: El) => fire("click", target),
    key: (key: string) => fire("keydown", body, { key }),
    /** The host can now fetch the image it could not before. */
    recover: (title: string) => {
      unavailable.delete(tile(title).getAttribute("href") ?? "");
    },
    /** Refresh refills the Evidence row with new tile nodes, without a live swap. */
    refill: (next: Shot[]) => {
      tiles = next.map(make);
    },
    /** A live refresh or refilled Evidence row: new tile nodes, then the page is told. */
    swap: (next: Shot[]) => {
      tiles = next.map(make);
      for (const listener of listeners["hephaestus:live-swap"] ?? []) listener(event(body));
    },
    /** What the popup shows now. */
    showing: () => ({
      open: body.children.some((child) => child.className === "lightbox" && child.popoverOpen),
      src: find("lb-img").getAttribute("src"),
      title: find("lb-title").textContent,
      position: find("lb-pos").textContent,
      badge: find("shot-label").hidden ? null : find("shot-label").textContent,
    }),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const THREE: Shot[] = [
  { title: "Before: the menu", label: "before" },
  { title: "After: the menu", label: "after" },
  { title: "Settings page" },
];

describe("the screenshot lightbox", () => {
  it("is served from a script address", () => {
    expect(LIGHTBOX_SCRIPT_PATH).toBe("/assets/lightbox.js");
  });

  it("opens a tile in a popup on the page with its title, badge, and position", async () => {
    const lb = boot(THREE);

    const click = lb.clickTile("After: the menu");
    await settle();

    // The link's new tab does not open.
    expect(click.defaultPrevented).toBe(true);
    expect(lb.showing()).toEqual({
      open: true,
      src: lb.tile("After: the menu").getAttribute("href"),
      title: "After: the menu",
      position: "2 of 3",
      badge: "After",
    });
    expect(lb.find("shot-label").className).toBe("shot-label after");
    expect(lb.box?.getAttribute("role")).toBe("dialog");
    expect(lb.page.focused).toBe(lb.find("lb-close"));
  });

  it("steps through the tiles in order with the buttons and arrow keys, wrapping both ways", async () => {
    const lb = boot(THREE);
    lb.clickTile("Before: the menu");
    await settle();
    const seen = (): string => `${lb.showing().position} ${lb.showing().title}`;

    const steps: string[] = [seen()];
    lb.click(lb.find("lb-next"));
    await settle();
    steps.push(seen());
    lb.key("ArrowRight");
    await settle();
    steps.push(seen());
    lb.click(lb.find("lb-next"));
    await settle();
    steps.push(seen());
    lb.key("ArrowLeft");
    await settle();
    steps.push(seen());
    lb.click(lb.find("lb-prev"));
    await settle();
    steps.push(seen());

    expect(steps).toEqual([
      "1 of 3 Before: the menu",
      "2 of 3 After: the menu",
      "3 of 3 Settings page",
      "1 of 3 Before: the menu",
      "3 of 3 Settings page",
      "2 of 3 After: the menu",
    ]);
    lb.key("ArrowRight");
    await settle();
    // A screenshot with no marker shows no badge.
    expect(lb.showing().badge).toBeNull();
  });

  it("opens nothing for a tile the host could not fetch, and skips it when stepping", async () => {
    const lb = boot([
      { title: "First" },
      { title: "Gone", unavailable: true },
      { title: "Third" },
      { title: "Fourth" },
    ]);

    lb.clickTile("First");
    await settle();
    // The count leaves out the placeholder before stepping ever reaches it.
    expect(lb.showing().position).toBe("1 of 3");
    const titles: string[] = [];
    for (let i = 0; i < 4; i++) {
      lb.key("ArrowRight");
      await settle();
      titles.push(`${lb.showing().position} ${lb.showing().title}`);
    }
    expect(titles).toEqual(["2 of 3 Third", "3 of 3 Fourth", "1 of 3 First", "2 of 3 Third"]);

    lb.key("Escape");
    const click = lb.clickTile("Gone");
    await settle();
    expect(click.defaultPrevented).toBe(true);
    expect(lb.showing().open).toBe(false);
    // Each tile is asked about once while its node is on the page.
    expect(lb.fetches).toEqual(
      ["First", "Gone", "Third", "Fourth"].map((t) => lb.tile(t).getAttribute("href")),
    );
  });

  it("steps to a screenshot whose lazy thumbnail has not loaded", async () => {
    const lb = boot([
      { title: "First" },
      { title: "Second", offscreen: true },
      { title: "Third", offscreen: true },
    ]);
    lb.clickTile("First");
    await settle();

    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      lb.key("ArrowRight");
      await settle();
      seen.push(`${lb.showing().position} ${lb.showing().title}`);
    }

    expect(seen).toEqual(["2 of 3 Second", "3 of 3 Third", "1 of 3 First"]);
  });

  it("opens a tile again once Refresh brings back its image", async () => {
    const shots: Shot[] = [
      { title: "First" },
      { title: "Gone", unavailable: true },
      { title: "Third" },
    ];
    const lb = boot(shots);
    lb.clickTile("Gone");
    await settle();
    expect(lb.box?.popoverOpen ?? false).toBe(false);

    lb.recover("Gone");
    lb.refill(shots.map((shot) => ({ title: shot.title })));
    lb.clickTile("Gone");
    await settle();

    expect(lb.showing()).toMatchObject({ open: true, title: "Gone", position: "2 of 3" });
    lb.key("ArrowRight");
    await settle();
    lb.key("ArrowRight");
    await settle();
    expect(lb.showing()).toMatchObject({ title: "First", position: "1 of 3" });
    lb.key("ArrowRight");
    await settle();
    expect(lb.showing()).toMatchObject({ title: "Gone", position: "2 of 3" });
  });

  it("stays on the one screenshot when a PR has only one", async () => {
    const lb = boot([{ title: "Only" }]);
    lb.clickTile("Only");
    await settle();

    lb.key("ArrowRight");
    await settle();
    lb.key("ArrowLeft");
    await settle();

    expect(lb.showing()).toMatchObject({ open: true, title: "Only", position: "1 of 1" });
  });

  it("closes with the close button, Escape, or a click outside the image, and puts focus back on its tile", async () => {
    const lb = boot(THREE);
    const ways: [string, () => void][] = [
      ["button", () => lb.click(lb.find("lb-close"))],
      ["Escape", () => lb.key("Escape")],
      ["outside", () => lb.click(lb.find("lb-stage"))],
      ["backdrop", () => lb.click(lb.box as El)],
    ];
    for (const [way, closeIt] of ways) {
      lb.clickTile("Settings page");
      await settle();
      expect(lb.showing().open, way).toBe(true);
      lb.click(lb.find("lb-img"));
      expect(lb.showing().open, `${way}: a click on the image keeps it open`).toBe(true);

      closeIt();

      expect(lb.showing().open, way).toBe(false);
      expect(lb.page.focused, way).toBe(lb.tile("Settings page"));
    }
  });

  it("stays open on its screenshot when a live refresh swaps in new tiles", async () => {
    const lb = boot(THREE);
    lb.clickTile("After: the menu");
    await settle();

    lb.swap([{ title: "New first" }, ...THREE]);

    expect(lb.showing()).toMatchObject({
      open: true,
      title: "After: the menu",
      position: "3 of 4",
    });
    lb.key("ArrowRight");
    await settle();
    expect(lb.showing()).toMatchObject({ title: "Settings page", position: "4 of 4" });
    lb.key("Escape");
    // Focus goes to the tile now in the page, not the one the refresh replaced.
    expect(lb.page.focused).toBe(lb.tile("After: the menu"));
  });

  it("leaves a click with a modifier key, and a browser without popovers, to the tile's link", async () => {
    const lb = boot(THREE);
    const modified = lb.clickTile("Settings page", { ctrlKey: true });
    await settle();
    expect(modified.defaultPrevented).toBe(false);
    expect(lb.box).toBeUndefined();

    const old = boot(THREE, { popovers: false });
    const plain = old.clickTile("Settings page");
    await settle();
    expect(plain.defaultPrevented).toBe(false);
  });
});
