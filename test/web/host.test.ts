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
  hostname: () => "anvil",
  osRelease: () => 'NAME="Ubuntu"\nVERSION_ID="26.04"\n',
  addresses: () => ["127.0.0.1", "2001:db8::9", "fe80::1%eth0", "192.0.2.5", "::1", "169.254.0.9"],
  ioPressure: () => undefined,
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
  const { status, html } = await dashboard.get("/machines?open=host");
  expect(status).toBe(200);
  const main = html.slice(html.indexOf('<main id="main"'));
  const row = main.indexOf('<details class="xrow mrow" open>');
  expect(row).toBeGreaterThan(-1);
  return main.slice(row, main.indexOf("</details>", row));
}

/** The value beside a label in the open host row's facts, without its tags. */
function value(row: string, label: string): string {
  const match = new RegExp(`<dt>${label}</dt><dd>(.*?)</dd>`).exec(row);
  expect(match, label).not.toBeNull();
  return (match?.[1] ?? "").replace(/<[^>]+>/g, "");
}

describe("the host's row on Machines", () => {
  it("is the first row, named for the host and its OS, under Machines in the sidebar", async () => {
    const row = await hostPage(probe);
    expect(row).toContain('<span class="title">anvil</span>');
    expect(row).toContain("host &middot; Ubuntu 26.04");
    const page = (await (dashboard as Dashboard).get("/machines")).html;
    expect(page).toContain('<a href="/machines" aria-current="page">');
    expect(page.indexOf(">anvil<")).toBeLessThan(page.indexOf(">worker one<"));
  });

  it("shows CPU, memory, disk, uptime, and both services", async () => {
    const row = await hostPage(probe);
    expect(value(row, "CPU")).toBe("8 cores, load 0.50, 1.00, 1.50 (1, 5, 15 min)");
    expect(value(row, "Memory")).toBe("12.0 of 16.0 GiB, 4.0 GiB free");
    expect(value(row, "Disk")).toBe("60.0 of 100.0 GiB, 40.0 GiB free");
    expect(value(row, "Uptime")).toBe("1 d 1 h");
    expect(value(row, "Services")).toBe("Hephaestus Hermes gateway: failed");
    expect(row).toContain('<span class="st t-done">');
    expect(row).toContain('<span class="st t-bad">');
    // Load 1.00 over 8 cores; memory and disk as used.
    expect(row).toContain('style="width:13%"></span></span>13%</span>');
    expect(row).toContain('style="width:75%"></span></span>75%</span>');
    expect(row).toContain('style="width:60%"></span></span>60%</span>');
  });

  it("refreshes itself with a script and, without one, a meta refresh", async () => {
    dashboard = await startDashboard();
    const { html } = await dashboard.get("/machines?open=host");
    expect(html).toContain(
      '<noscript><meta http-equiv="refresh" content="10;url=/machines?open=host"></noscript>',
    );
    expect(html).toMatch(/<script src="\/assets\/live\.js" data-live-seconds="10"/);
    // Every value is in the HTML the server sends, so a browser without scripts shows them all.
    expect(html).toContain("92%</span>");
  });

  it("says a CPU value could not be read instead of showing zero", async () => {
    const row = await hostPage({ ...probe, cpuCount: () => 0, loadAverage: failing });
    expect(value(row, "CPU")).toBe("Could not be read");
    expect(row).not.toContain('style="width:0%"');
    expect((await hostPage({ ...probe, loadAverage: () => [] })).includes("0.00")).toBe(false);
  });

  it("says memory could not be read instead of showing zero", async () => {
    for (const broken of [
      { ...probe, totalMemory: () => 0 },
      { ...probe, freeMemory: failing },
      { ...probe, freeMemory: () => 32 * GIB },
    ]) {
      expect(value(await hostPage(broken), "Memory")).toBe("Could not be read");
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
      expect(value(await hostPage(broken), "Disk")).toBe("Could not be read");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("says uptime could not be read instead of showing zero", async () => {
    for (const broken of [
      { ...probe, uptimeSeconds: () => 0 },
      { ...probe, uptimeSeconds: failing },
    ]) {
      expect(value(await hostPage(broken), "Uptime")).toBe("Could not be read");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("shows the host's non-loopback, non-link-local addresses, IPv4 first, beside System", async () => {
    const row = await hostPage(probe);
    expect(value(row, "Address")).toBe("192.0.2.5, 2001:db8::9");
    expect(row.indexOf("<dt>Address</dt>")).toBeLessThan(row.indexOf("<dt>Uptime</dt>"));
  });

  it("says the addresses could not be read when the host lists none or the read fails", async () => {
    for (const broken of [
      { ...probe, addresses: failing },
      { ...probe, addresses: () => ["127.0.0.1", "::1"] },
    ]) {
      expect(value(await hostPage(broken), "Address")).toBe("Could not be read");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("says a service's state is unknown when systemd cannot be asked", async () => {
    for (const broken of [
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error("no")),
    ]) {
      const row = await hostPage(probe, broken);
      expect(value(row, "Services")).toBe("Hephaestus: unknown Hermes gateway: unknown");
      expect(row).toContain("Service state unknown");
      await dashboard?.close();
      dashboard = undefined;
    }
  });

  it("escapes a state systemd reports", async () => {
    const row = await hostPage(probe, () => Promise.resolve("<odd>"));
    expect(row).toContain("&lt;odd&gt;");
    expect(row).not.toContain("<odd>");
  });
});
