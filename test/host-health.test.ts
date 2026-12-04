import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatHostHealth,
  hostHealth,
  readHost,
  readServices,
  type HostProbe,
} from "../src/host-health.js";
import { openStore } from "../src/store.js";

const NOW = new Date("2026-11-25T12:00:00Z");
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
  addresses: () => ["192.0.2.5"],
  ioPressure: () =>
    "some avg10=70.00 avg60=65.10 avg300=50.00 total=1\nfull avg10=40.00 avg60=35.25 avg300=30.00 total=1\n",
};

const SERVICES = { service: "active", hermesGateway: null };

describe("hostHealth", () => {
  it("reports CPU, memory, disk, uptime, services, workers, and recent errors", () => {
    const db = openStore(":memory:");
    db.prepare(
      `INSERT INTO workers (environment_id, label, enabled, deployed_version, instance_problem, created_at, updated_at)
       VALUES ('e1', 'Worker one', 1, 3, 'not signed in', 'x', 'x')`,
    ).run();
    db.prepare(
      `INSERT INTO workers (environment_id, label, enabled, deployed_version, facts, created_at, updated_at)
       VALUES ('e2', 'Worker two', 1, 3, ?, 'x', 'x')`,
    ).run(
      JSON.stringify({
        at: "2026-11-25T11:45:00.000Z",
        os: { name: "Ubuntu", version: "24.04" },
        arch: "x86_64",
        tools: {},
        resources: {
          cpu: { load: { oneMinute: 2, fiveMinutes: 1.5, fifteenMinutes: 1 }, cores: 4 },
          memory: { totalBytes: 8 * GIB, availableBytes: 2 * GIB },
          disk: null,
        },
      }),
    );
    const call = db.prepare(
      "INSERT INTO mcp_calls (role, tool, arguments, ok, result, at) VALUES ('lead', ?, '{}', ?, ?, ?)",
    );
    call.run(
      "start_work",
      0,
      JSON.stringify({ error: "task is not admitted" }),
      "2026-11-25T10:00:00Z",
    );
    call.run("start_work", 1, "{}", "2026-11-25T10:30:00Z");
    call.run("escalate", 0, JSON.stringify({ error: "too old" }), "2026-11-01T10:00:00Z");
    db.prepare(
      `INSERT INTO factory_launches (client_request_id, environment_id, title, provider_instance_id, model, config_version, status, error, created_at, updated_at)
       VALUES ('r1', 'e1', 't', 'i', 'm', 1, 'failed', 'T3 was unreachable', 'x', '2026-11-25T11:00:00Z')`,
    ).run();

    const health = hostHealth(db, {
      path: "/",
      window: "24h",
      now: NOW,
      probe,
      services: SERVICES,
    });
    expect(health.cpu).toEqual({
      cores: 8,
      load: { oneMinute: 0.5, fiveMinutes: 1, fifteenMinutes: 1.5 },
    });
    expect(health.memory).toMatchObject({ usedPercent: 75 });
    expect(health.disk).toMatchObject({ usedPercent: 60 });
    expect(health.uptimeSeconds).toBe(90_000);
    expect(health.hephaestus).toEqual({
      processUptimeSeconds: 3700,
      service: "active",
      hermesGateway: null,
    });
    expect(health.workers).toMatchObject([
      { label: "Worker one", enabled: true, deployedVersion: 3, problem: "not signed in" },
      { label: "Worker two", enabled: true, deployedVersion: 3, problem: null },
    ]);
    expect(health.workers[0]?.resources.disk).toEqual({
      available: false,
      reason: "never",
      lastReportAt: null,
    });
    expect(health.workers[1]?.resources.memory).toEqual({
      available: true,
      at: "2026-11-25T11:45:00.000Z",
      value: { usedPercent: 75, totalBytes: 8 * GIB, availableBytes: 2 * GIB },
    });
    expect(health.recentErrors.map((error) => [error.source, error.message])).toEqual([
      ["thread launch", "T3 was unreachable"],
      ["tool call start_work", "task is not admitted"],
    ]);

    const text = formatHostHealth(health);
    expect(text).toContain("CPU: 8 cores, load average 0.50 (1 min)");
    expect(text).toContain("Memory: 75% used, 4.0 GiB free of 16.0 GiB");
    expect(text).toContain("Disk: 60% used");
    expect(text).toContain("Host uptime: 1 d 1 h");
    expect(text).toContain("Hephaestus service: active");
    expect(text).toContain("Hermes gateway service: unknown (systemd could not be asked)");
    expect(text).toContain("Worker one: enabled, config version 3, problem: not signed in");
    expect(text).toContain(
      "Resources: load average unavailable (not reported yet); memory unavailable (not reported yet); disk unavailable (not reported yet).",
    );
    expect(text).toContain(
      "Resources: load average 2.00 (1 min), 1.50 (5 min), 1.00 (15 min) on 4 cores (reported 2026-11-25T11:45:00.000Z); memory 75% used, 2.0 GiB available of 8.0 GiB (reported 2026-11-25T11:45:00.000Z); disk unavailable (the worker could not read it in its report at 2026-11-25T11:45:00.000Z).",
    );
    expect(text).not.toMatch(/\|/);
  });

  it("shows no resource values for a worker T3 says is offline, even with a fresh report", () => {
    const db = openStore(":memory:");
    const facts = JSON.stringify({
      at: "2026-11-25T11:55:00.000Z",
      os: { name: null, version: null },
      arch: null,
      tools: {},
      resources: {
        cpu: { load: { oneMinute: 1, fiveMinutes: 1, fifteenMinutes: 1 }, cores: 4 },
        memory: { totalBytes: 8 * GIB, availableBytes: 2 * GIB },
        disk: { totalBytes: 100 * GIB, freeBytes: 10 * GIB },
      },
    });
    db.prepare(
      `INSERT INTO workers (environment_id, label, enabled, facts, created_at, updated_at)
       VALUES ('e1', 'Worker one', 1, ?, 'x', 'x'), ('e2', 'Worker two', 1, ?, 'x', 'x')`,
    ).run(facts, facts);

    const health = hostHealth(db, {
      path: "/",
      now: NOW,
      probe,
      services: SERVICES,
      links: new Map([
        ["e1", false],
        ["e2", true],
      ]),
    });

    expect(health.workerLinks).toBe("checked");
    expect(health.workers[0]?.resources.memory).toEqual({
      available: false,
      reason: "offline",
      lastReportAt: "2026-11-25T11:55:00.000Z",
    });
    expect(health.workers[1]?.resources.memory.available).toBe(true);
    const text = formatHostHealth(health);
    expect(text).toContain("- Workers:\n");
    const lines = text.split("\n");
    const one = lines.findIndex((line) => line.includes("- Worker one:"));
    expect(lines[one + 1]).toContain("memory unavailable (the worker is offline)");
    expect(lines[one + 1]).not.toContain("75% used");
    expect(lines[one + 3]).toContain("memory 75% used");
    expect(formatHostHealth({ ...health, workerLinks: "unknown" })).toContain(
      "- Workers (T3 did not answer, so whether each is online is unknown):",
    );
  });

  it("says when the disk cannot be read and no errors are recorded", () => {
    const db = openStore(":memory:");
    const health = hostHealth(db, {
      path: "/",
      now: NOW,
      probe: { ...probe, disk: () => undefined },
      services: SERVICES,
    });
    expect(health.disk).toBeNull();
    const text = formatHostHealth(health);
    expect(text).toContain("Disk: could not be read.");
    expect(text).toContain("Workers: none set up.");
    expect(text).toContain("Recent errors: none recorded in the last 24h.");
  });

  it("reads real numbers from the system", () => {
    const db = openStore(":memory:");
    const health = hostHealth(db, { path: "/", now: NOW, services: SERVICES });
    expect(health.cpu.cores).toBeGreaterThan(0);
    expect(health.memory.totalBytes).toBeGreaterThan(0);
    expect(health.uptimeSeconds).toBeGreaterThan(0);
  });
});

/** A systemctl on PATH that notes each call and answers as the real one would, after a wait. */
describe("host probes", () => {
  let bin: string;
  let path: string | undefined;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "hephaestus-systemctl-"));
    writeFileSync(
      join(bin, "systemctl"),
      `#!/bin/sh\ntouch "${bin}/called"\nsleep 0.3\nif [ "$3" = hephaestus.service ]; then echo active; exit 0; fi\necho inactive\nexit 3\n`,
      { mode: 0o755 },
    );
    path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  });

  it("reads the host's numbers from the system without asking systemd", () => {
    const host = readHost({ path: "/" });
    expect(host.cores).toBeGreaterThan(0);
    expect(host.load).not.toBeNull();
    expect(host.memory?.totalBytes).toBeGreaterThan(0);
    expect(host.disk?.totalBytes).toBeGreaterThan(0);
    expect(host.uptimeSeconds).toBeGreaterThan(0);
    expect(existsSync(join(bin, "called"))).toBe(false);
  });

  it("reads IO pressure from the full line's avg60, or gives null where the kernel has none", () => {
    expect(readHost({ path: "/", probe }).ioPressure).toBe(35.25);
    for (const value of [0, 100]) {
      const text = `full avg10=0.00 avg60=${String(value)}.00 avg300=0.00 total=1\n`;
      expect(readHost({ path: "/", probe: { ...probe, ioPressure: () => text } }).ioPressure).toBe(
        value,
      );
    }
    for (const ioPressure of [
      () => undefined,
      () => "some avg10=1.00 avg60=2.00 avg300=3.00 total=1\n",
      () => "full avg10=1.00 avg60=nope avg300=3.00 total=1\n",
      () => "full avg10=1.00 avg60=100.01 avg300=3.00 total=1\n",
      () => {
        throw new Error("no such file");
      },
    ]) {
      expect(readHost({ path: "/", probe: { ...probe, ioPressure } }).ioPressure).toBeNull();
    }
  });

  it("names the host and its OS from os-release, or gives null for either it cannot read", () => {
    expect(readHost({ path: "/", probe })).toMatchObject({ name: "anvil", os: "Ubuntu 26.04" });
    expect(
      readHost({
        path: "/",
        probe: { ...probe, hostname: () => " ", osRelease: () => "NAME=Arch Linux\n" },
      }),
    ).toMatchObject({ name: null, os: "Arch Linux" });
    expect(
      readHost({
        path: "/",
        probe: {
          ...probe,
          hostname: () => {
            throw new Error("no name");
          },
          osRelease: () => undefined,
        },
      }),
    ).toMatchObject({ name: null, os: null });
  });

  it("asks systemd for the service states without blocking the event loop", async () => {
    // The fake systemctl answers after 0.3 s, so a timer due at 50 ms fires first only when
    // nothing waits on systemctl synchronously.
    const order: string[] = [];
    setTimeout(() => order.push("timer"), 50);
    const states = await readServices().then((value) => {
      order.push("services");
      return value;
    });
    expect(order).toEqual(["timer", "services"]);
    expect(states).toEqual({ service: "active", hermesGateway: "inactive" });
  });

  it("gives null for a service whose probe fails", async () => {
    expect(
      await readServices((unit) =>
        unit === "hephaestus.service"
          ? Promise.reject(new Error("no systemd"))
          : Promise.resolve("failed"),
      ),
    ).toEqual({ service: null, hermesGateway: "failed" });
  });
});
