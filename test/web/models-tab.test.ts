import { afterEach, describe, expect, it } from "vitest";
import { saveSettingsOf, sampleConfig } from "../config/fixtures.js";
import { AT_ONCE } from "../../src/web/config-page.js";
import { pageText, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

/** The Models tab with an Implement backup on Codex and no Review backup. */
async function models(): Promise<string> {
  dashboard = await startDashboard({ configRepo: "octo/hephaestus-config" });
  const config = sampleConfig();
  config.factory.models.claude.backup = { provider: "codex", model: "gpt-6.2-sol" };
  const version = dashboard.store.createVersion({
    document: config,
    author: "owner",
    message: "",
    parentId: 1,
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
  saveSettingsOf(dashboard.store, config);
  return (await dashboard.get("/settings/models")).html;
}

function rowOf(html: string, id: string): string {
  return new RegExp(`<li [^>]*id="${id}"[^>]*>.*?</li>`).exec(html)?.[0] ?? "";
}

/** The attributes on an element's opening tag, each name to its value, "" for a bare one. */
function attributes(element: string): Map<string, string> {
  const tag = /^<\w+([^>]*)>/.exec(element)?.[1] ?? "";
  return new Map(
    [...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((match) => [match[1] ?? "", match[2] ?? ""]),
  );
}

/** Each button in the html: its attributes and the label it shows. */
function buttonsOf(html: string): { attributes: Map<string, string>; label: string }[] {
  return [...html.matchAll(/<button\b[^>]*>(.*?)<\/button>/g)].map((match) => ({
    attributes: attributes(match[0]),
    label: pageText(match[1] ?? "").trim(),
  }));
}

describe("Models tab backups", () => {
  it("shows a set backup as an indented row that says when it is used, with Remove", async () => {
    const html = await models();

    const row = rowOf(html, "backup-claude");
    const own = attributes(row);
    expect(own.has("data-backup")).toBe(true);
    expect(own.get("data-adder")).toBe("add-backup-claude");
    expect(own.has("data-unset")).toBe(false);
    expect(pageText(row)).toContain("Implement backup");
    expect(pageText(row)).toContain("Used when Implement runs out of usage.");
    const remove = buttonsOf(row).find((button) => button.attributes.has("data-remove-override"));
    expect(remove?.label).toBe("Remove");
    const adder = rowOf(html, "add-backup-claude");
    expect(attributes(adder).has("hidden")).toBe(true);
    expect(buttonsOf(adder).map((button) => button.label)).toEqual(["Add an Implement backup"]);
  });

  it("offers Add a Review backup in place of a backup row while none is set", async () => {
    const html = await models();

    const row = attributes(rowOf(html, "backup-codex"));
    expect(row.has("data-backup")).toBe(true);
    expect(row.has("data-unset")).toBe(true);
    expect(row.get("data-adder")).toBe("add-backup-codex");
    const add = buttonsOf(rowOf(html, "add-backup-codex"));
    expect(add.map((button) => [button.attributes.get("data-add-row"), button.label])).toEqual([
      ["backup-codex", "Add a Review backup"],
    ]);
  });
});

describe("Planning and chat model wording", () => {
  it("says on the Models tab and the planning model page that a change applies at once", async () => {
    const atOnce = AT_ONCE.slice(0, -1).toLowerCase();
    const html = await models();

    expect(pageText(html).toLowerCase()).toContain(atOnce);
    const page = (await current().get("/settings/models/planning")).html;
    expect(pageText(page).toLowerCase()).toContain(atOnce);
  });
});
