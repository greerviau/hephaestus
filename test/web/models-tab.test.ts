import { afterEach, describe, expect, it } from "vitest";
import { sampleConfig } from "../config/fixtures.js";
import { startDashboard, type Dashboard } from "./dashboard.js";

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
  return (await dashboard.get("/settings/models")).html;
}

function rowOf(html: string, id: string): string {
  return new RegExp(`<li [^>]*id="${id}"[^>]*>.*?</li>`).exec(html)?.[0] ?? "";
}

describe("Models tab backups", () => {
  it("shows a set backup as an indented row that says when it is used, with Remove", async () => {
    const html = await models();

    const row = rowOf(html, "backup-claude");
    expect(row).toMatch(
      /^<li class="row job" data-provider-row data-backup id="backup-claude" data-adder="add-backup-claude">/,
    );
    expect(row).toContain('<span class="title">Implement backup</span>');
    expect(row).toContain('<span class="subline">Used when Implement runs out of usage.</span>');
    expect(row).toContain(
      '<button type="button" class="link" data-remove-override hidden>Remove</button>',
    );
    expect(rowOf(html, "add-backup-claude")).toContain(" hidden>");
    expect(rowOf(html, "add-backup-claude")).toContain(">Add an Implement backup</button>");
  });

  it("offers Add a Review backup in place of a backup row while none is set", async () => {
    const html = await models();

    expect(rowOf(html, "backup-codex")).toMatch(
      /^<li class="row job" data-provider-row data-backup id="backup-codex" data-adder="add-backup-codex" data-unset>/,
    );
    expect(rowOf(html, "add-backup-codex")).toBe(
      '<li class="row add-backup" id="add-backup-codex" hidden><button type="button" class="link" data-add-row="backup-codex">Add a Review backup</button></li>',
    );
  });
});

describe("Planning and chat model wording", () => {
  it("says on the Models tab and the planning model page that a change applies at once", async () => {
    const html = await models();

    expect(html).toContain(
      '<h2>Planning and chat</h2><span class="r">on the Hephaestus host &middot; applies at once, outside config versions</span>',
    );
    const page = (await current().get("/settings/models/planning")).html;
    expect(page).toContain("Applies at once, outside config versions.");
  });
});
