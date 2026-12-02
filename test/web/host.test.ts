import { afterEach, describe, expect, it } from "vitest";
import {
  readHost,
  readServices,
  type HostProbe,
  type ServiceProbe,
} from "../../src/host-health.js";
import { startDashboard, type Dashboard } from "./dashboard.js";

const GIB = 1024 ** 3;

const probe: HostProbe = {
  loadAverage: () => [0.5, 1, 1.5],
  cpuCount: () => 8,
  totalMemory: () => 16 * GIB,
  freeMemory: () => 4 * GIB,
  disk: () => ({ total: 100 * GIB, free: 40 * GIB }),
  uptimeSeconds: () => 90_000,
  processUptimeSeconds: () => 3_700,
};

const systemd: ServiceProbe = (unit) =>
  Promise.resolve(unit === "hephaestus.service" ? "active" : "failed");

const failing = (): never => {
  throw new Error("cannot read");
};

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

async function hostPage(source: HostProbe, services: ServiceProbe = systemd): Promise<string> {
  dashboard = await startDashboard({
    host: () => readHost({ path: "/", probe: source }),
    services: () => readServices(services),
  });
  const { status, html } = await dashboard.get("/host");
  expect(status).toBe(200);
  return main(html);
}

function main(html: string): string {
  return html.slice(html.indexOf('<main id="main"'));
}

/** The value beside a label in the page's key-value lists. */
function value(html: string, section: string, label: string): string {
  const at = html.indexOf(`<h2>${section}`);
  expect(at, section).toBeGreaterThan(-1);
  const match = new RegExp(`<dt>${label}</dt><dd>(.*?)</dd>`).exec(html.slice(at));
  expect(match, `${section} ${label}`).not.toBeNull();
  return (match?.[1] ?? "").replace(/<[^>]+>/g, "");
}

describe("Host page", () => {
  it("is linked from the sidebar and marked current there", async () => {
    dashboard = await startDashboard();
    const { html } = await dashboard.get("/");
    expect(html).toContain('<a href="/host"><span class="lbl">Host</span>');
    const host = (await dashboard.get("/host")).html;
    expect(host).toContain('<a href="/host" aria-current="page">');
    expect(host).toContain("<title>Host - Hephaestus</title>");
  });

  it("shows CPU, memory, disk, uptime, and both services", async () => {
    const html = await hostPage(probe);
    expect(value(html, "CPU", "Cores")).toBe("8");
    expect(value(html, "CPU", "Load average")).toBe("0.50 (1 min), 1.00 (5 min), 1.50 (15 min)");
    expect(value(html, "Memory", "Used")).toBe("75%, 12.0 GiB of 16.0 GiB");
    expect(value(html, "Memory", "Free")).toBe("4.0 GiB");
    expect(value(html, "Disk", "Used")).toBe("60%");
    expect(value(html, "Disk", "Free")).toBe("40.0 GiB of 100.0 GiB");
    expect(value(html, "Uptime", "Host up")).toBe("1 d 1 h");
    expect(value(html, "Services", "Hephaestus")).toBe("Active");
    expect(value(html, "Services", "Hermes gateway")).toBe("Failed");
    expect(html).toContain('<span class="st t-done">');
    expect(html).toContain('<span class="st t-bad">');
  });

  it("refreshes itself with a script and, without one, a meta refresh", async () => {
    dashboard = await startDashboard();
    const { html } = await dashboard.get("/host");
    expect(html).toContain(
      '<noscript><meta http-equiv="refresh" content="10;url=/host"></noscript>',
    );
    expect(html).toMatch(/<script src="\/assets\/live\.js" data-live-seconds="10"/);
    // Every value is in the HTML the server sends, so a browser without scripts shows them all.
    expect(main(html)).toContain("92.4%");
  });

  it("says a CPU value could not be read instead of showing zero", async () => {
    const html = await hostPage({ ...probe, cpuCount: () => 0, loadAverage: failing });
    expect(value(html, "CPU", "Cores")).toBe("Could not be read");
    expect(value(html, "CPU", "Load average")).toBe("Could not be read");
    expect((await hostPage({ ...probe, loadAverage: () => [] })).includes("0.00")).toBe(false);
  });

  it("says memory could not be read instead of showing zero", async () => {
    for (const broken of [
      { ...probe, totalMemory: () => 0 },
      { ...probe, freeMemory: failing },
      { ...probe, freeMemory: () => 32 * GIB },
    ]) {
      const html = await hostPage(broken);
      expect(value(html, "Memory", "Used")).toBe("Could not be read");
      expect(value(html, "Memory", "Free")).toBe("Could not be read");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("says the disk could not be read instead of showing zero", async () => {
    for (const broken of [
      { ...probe, disk: () => undefined },
      { ...probe, disk: failing },
      { ...probe, disk: () => ({ total: 0, free: 0 }) },
    ]) {
      const html = await hostPage(broken);
      expect(value(html, "Disk", "Used")).toBe("Could not be read");
      expect(value(html, "Disk", "Free")).toBe("Could not be read");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("says uptime could not be read instead of showing zero", async () => {
    for (const broken of [
      { ...probe, uptimeSeconds: () => 0 },
      { ...probe, uptimeSeconds: failing },
    ]) {
      const html = await hostPage(broken);
      expect(value(html, "Uptime", "Host up")).toBe("Could not be read");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("says a service's state is unknown when systemd cannot be asked", async () => {
    for (const broken of [
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error("no")),
    ]) {
      const html = await hostPage(probe, broken);
      expect(value(html, "Services", "Hephaestus")).toBe("Unknown: systemd could not be asked");
      expect(value(html, "Services", "Hermes gateway")).toBe("Unknown: systemd could not be asked");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("escapes a state systemd reports", async () => {
    const html = await hostPage(probe, () => Promise.resolve("<odd>"));
    expect(html).toContain("&lt;odd&gt;");
    expect(html).not.toContain("<odd>");
  });
});
