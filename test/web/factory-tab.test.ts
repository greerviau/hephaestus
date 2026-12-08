import { afterEach, describe, expect, it } from "vitest";
import type { FactoryConfig } from "../../src/config/document.js";
import { saveSettingsOf, sampleConfig } from "../config/fixtures.js";
import { readyWorker, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

/** Starts a dashboard with one ready worker, deploys `config` on top of v1, and saves its settings. */
async function withConfig(config: FactoryConfig): Promise<number> {
  dashboard = await startDashboard({
    configRepo: "octo/hephaestus-config",
    workers: [readyWorker()],
  });
  const version = dashboard.store.createVersion({
    document: config,
    author: "owner",
    message: "",
    parentId: 1,
  });
  dashboard.store.approve(version.id);
  dashboard.store.markDeployed(version.id);
  saveSettingsOf(dashboard.store, config);
  return version.id;
}

/** The section of the Factory tab under this heading. */
function sectionOf(html: string, title: string): string {
  const start = html.indexOf(`<h2>${title}`);
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('<section class="sec', start);
  return html.slice(start, end === -1 ? html.indexOf("</form>", start) : end);
}

async function factoryTab(cookie?: string): Promise<string> {
  if (cookie === undefined) return (await current().get("/settings")).html;
  const response = await fetch(`${current().base}/settings`, {
    headers: { cookie: `${current().cookie}; ${cookie}` },
  });
  return response.text();
}

describe("Factory tab limits", () => {
  it("puts the four thread limits in two columns and leaves the reserves to their own section", async () => {
    await withConfig(sampleConfig());

    const limits = sectionOf(await factoryTab(), "Limits");

    expect(limits).toContain('<div class="grid2">');
    expect([...limits.matchAll(/<div class="setting">/g)]).toHaveLength(4);
    expect(limits).toMatch(/All workers\. The count resets at <time [^>]*data-local/);
    expect(limits).not.toContain("reserve");
  });
});

describe("Factory tab usage reserves", () => {
  it("sets the default and each provider's in one table, under a blank-field note", async () => {
    await withConfig(sampleConfig());

    const reserves = sectionOf(await factoryTab(), "Usage reserves");

    expect(reserves).toContain('<a href="/machines#accounts">Usage now</a>');
    expect(reserves).toMatch(
      /<td><span class="title">Every account<\/span> <span class="muted">default<\/span><\/td><td class="r" data-l="5-hour"><input [^>]*name="limits.reserveFiveHourPercent"/,
    );
    expect(reserves).toMatch(
      /<span class="title">Claude<\/span>.*name="providerReserves.claude.reserveFiveHourPercent"/,
    );
    expect(reserves).toMatch(
      /<span class="title">Codex<\/span>.*name="providerReserves.codex.reserveWeeklyPercent"/,
    );
    expect(reserves).toContain("A blank field uses the default.");
    expect(reserves.match(/reserveFiveHourPercent/g)?.length).toBeGreaterThan(3);
  });

  it("lists the overrides that are set with Remove, offers the rest to add, and gives the order of use once", async () => {
    const config = sampleConfig();
    config.factory.accounts = {
      team: {
        provider: "claude",
        home: "/srv/claude-team",
        workers: [],
        reserveFiveHourPercent: 30,
      },
    };
    await withConfig(config);

    const reserves = sectionOf(await factoryTab(), "Usage reserves");

    expect(reserves).toContain("<summary>Overrides for one account or worker (1 set)</summary>");
    const team =
      /<tr[^>]*>(?:(?!<\/tr>).)*accounts\.team\.reserveFiveHourPercent(?:(?!<\/tr>).)*<\/tr>/.exec(
        reserves,
      )?.[0];
    expect(team).toContain("Claude account team");
    expect(team).toContain('value="30"');
    expect(team).toContain("data-remove-override");
    expect(team).not.toContain("data-unset");
    const worker = readyWorker().label;
    expect(reserves).toMatch(new RegExp(`<tr data-unset[^>]*>(?:(?!</tr>).)*${worker} \\(Both\\)`));
    expect(reserves).toMatch(
      new RegExp(
        `<select [^>]*data-add-override[^>]*>.*<option value="[^"]+">${worker} \\(Claude\\)</option>`,
      ),
    );
    expect(reserves).toContain(
      "Order of use: a worker&#39;s reserve for one provider, then for both, then its account&#39;s, then the provider&#39;s, then the default.",
    );
  });
});

describe("Factory tab triage and research", () => {
  it("puts suggestions and the untriaged alert side by side, and research as four choices with a hint each", async () => {
    const config = sampleConfig();
    config.factory.research = { access: "allowlist", allowlist: ["github.com"] };
    await withConfig(config);

    const html = sectionOf(await factoryTab(), "Triage and research");

    expect(html).toMatch(
      /Suggestions on Triage.*<input type="checkbox" [^>]*name="suggestions"[^>]*checked>On<\/label>/,
    );
    expect(html).toContain("Untriaged task alert, minutes");
    expect(html).toContain("0 turns it off.");
    const levels: [string, string][] = [
      ["off", "Off"],
      ["allowlist", "Allowlist"],
      ["read-only", "Read-only"],
      ["open", "Open"],
    ];
    for (const [value, label] of levels) {
      expect(html).toMatch(
        new RegExp(
          `<input type="radio" name="research.access" value="${value}"[^>]*><span>${label}</span><span class="hint">`,
        ),
      );
    }
    expect(html).toMatch(/value="allowlist"[^>]* checked>/);
    expect(html).toContain(
      "One domain per line. github.com covers api.github.com, not githubusercontent.com.",
    );
    expect(html).toContain("It does not reset.");
    expect(html).toMatch(/name="research.private"[^>]*>On<\/label>/);
    expect(html).not.toContain("<select");
  });

  it("keeps the open risk under the choices, shown by the page only while Open is chosen", async () => {
    const config = sampleConfig();
    config.factory.research = { access: "read-only" };
    await withConfig(config);

    const html = sectionOf(await factoryTab(), "Triage and research");

    expect(html).toContain('<div class="open-risk"><div class="box warn">');
    expect(html).toContain("Open also reaches local and private network addresses");
  });
});

describe("Factory tab schedules", () => {
  it("gives a daily job On and a 24-hour time, in the host's time when the viewer shares its zone", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "0 2 * * *", prompt: "Improve." }];
    await withConfig(config);

    const html = sectionOf(await factoryTab(), "Schedules");

    expect(html).toContain('<div class="grid2">');
    expect(html).toMatch(
      /<input type="text" [^>]*name="cron.improver.nightly.time" value="02:00" inputmode="numeric"/,
    );
    expect(html).not.toContain('type="time"');
    expect(html).toContain("Every day at 02:00.");
    expect(html).toMatch(/name="cron.improver.nightly.on"[^>]*checked>On<\/label>/);
  });

  it("names the host's zone and adds the viewer's time when the two differ", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [{ name: "nightly", schedule: "0 2 * * *", prompt: "Improve." }];
    await withConfig(config);
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const viewer = host === "Asia/Kolkata" ? "America/New_York" : "Asia/Kolkata";

    const html = sectionOf(
      await factoryTab(`hephaestus_tz=${encodeURIComponent(viewer)}`),
      "Schedules",
    );

    expect(html).toContain(`Times are the host&#39;s, ${host}.`);
    expect(html).toMatch(/Every day at 02:00, \d\d:\d\d your time\./);
  });

  it("says a custom schedule in words, with its cron expression only in the custom field, and gives no time field or next run while it is off", async () => {
    const config = sampleConfig();
    config.roles.improver.cron = [
      { name: "weekly", schedule: "0 3 * * 1", prompt: "Review.", enabled: false },
    ];
    await withConfig(config);

    const html = sectionOf(await factoryTab(), "Schedules");

    expect(html).toContain("Mondays at 03:00, a custom schedule.");
    expect(html.split("0 3 * * 1")).toHaveLength(2);
    expect(html).toContain('name="cron.improver.weekly.custom" value="0 3 * * 1"');
    expect(html).not.toContain("Next run");
    expect(html).toMatch(/<summary>Edit<\/summary>/);
    expect(html).not.toMatch(/name="cron.improver.weekly.on"[^>]*checked/);
  });
});

describe("Factory tab resource alerts", () => {
  it("is a table of the host and workers by disk, memory, and load average", async () => {
    await withConfig(sampleConfig());

    const html = sectionOf(await factoryTab(), "Resource alerts");

    expect(html).toContain("0 turns an alert off");
    expect(html).toMatch(
      /<th class="r">Disk<\/th><th class="r">Memory<\/th><th class="r">Load<\/th>/,
    );
    expect(html).toMatch(
      /<td>Host<\/td><td class="r" data-l="Disk"><input [^>]*name="resourceAlerts.host.diskPercent"/,
    );
    expect(html).toMatch(/<td>Workers<\/td>/);
    expect(html).toContain("so it can pass 100.");
  });
});

describe("Factory tab save bar", () => {
  it("is one sticky bar that says settings apply at once and a schedule saves a version, with Deploy now and Discard", async () => {
    await withConfig(sampleConfig());

    const html = await factoryTab();

    expect(html.match(/class="savebar/g)).toHaveLength(1);
    expect(html).toContain('<div class="savebar sticky">');
    expect(html).toContain(
      '<span class="grow" data-unsaved role="status">Settings apply at once. A schedule change saves a version.</span>',
    );
    expect(html).toMatch(/<input type="checkbox" name="deploy" value="on" checked>Deploy now/);
    expect(html).toContain('<button type="reset" class="link">Discard</button>');
    expect(html).toMatch(/<button type="submit" class="primary"[^>]*>Save<\/button>/);
    expect(html).not.toMatch(/>Save as v\d+ on v\d+</);
  });
});
