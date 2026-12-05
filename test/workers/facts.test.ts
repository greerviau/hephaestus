import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RESOURCES_STALE_MS,
  normalizeLabels,
  parseFacts,
  resourceReadings,
  resourcesText,
  type WorkerFacts,
} from "../../src/workers/facts.js";

const AT = "2026-11-25T12:00:00.000Z";

function report(raw: unknown): string {
  return `\`\`\`\nFACTS ${JSON.stringify(raw)}\nDEPLOYED version=1\n\`\`\``;
}

describe("parseFacts", () => {
  it("reads a Linux worker's distribution, architecture, and tools", () => {
    const facts = parseFacts(
      report({
        system: "Linux",
        release: "6.8.0-45-generic",
        machine: "aarch64",
        linux: 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n',
        mac: null,
        windows: null,
        tools: {
          xcode: null,
          msvc: null,
          docker: "Docker version 27.3.1, build ce12230",
          node: "v22.11.0",
          python: "Python 3.12.3",
          git: "git version 2.43.0",
        },
      }),
      AT,
    );
    expect(facts).toEqual({
      at: AT,
      os: { name: "Ubuntu", version: "24.04" },
      arch: "arm64",
      tools: {
        xcode: { present: false },
        msvc: { present: false },
        docker: { present: true, version: "27.3.1" },
        node: { present: true, version: "22.11.0" },
        python: { present: true, version: "3.12.3" },
        git: { present: true, version: "2.43.0" },
      },
      resources: { cpu: null, memory: null, disk: null, ioPressure: null },
    });
  });

  it("falls back to the kernel release on a Linux without an os-release file", () => {
    const facts = parseFacts(
      report({ system: "Linux", release: "6.1.0", machine: "x86_64", linux: null, tools: {} }),
      AT,
    );
    expect(facts?.os).toEqual({ name: "Linux", version: "6.1.0" });
    expect(facts?.arch).toBe("x86_64");
  });

  it("reads a macOS worker's version and Xcode", () => {
    const facts = parseFacts(
      report({
        system: "Darwin",
        release: "24.1.0",
        machine: "arm64",
        linux: null,
        mac: "15.1",
        windows: null,
        tools: {
          xcode: "Xcode 16.1\nBuild version 16B40",
          msvc: null,
          docker: null,
          node: "v20.18.0",
          python: "Python 3.13.0",
          git: "git version 2.39.5 (Apple Git-154)",
        },
      }),
      AT,
    );
    expect(facts?.os).toEqual({ name: "macOS", version: "15.1" });
    expect(facts?.arch).toBe("arm64");
    expect(facts?.tools.xcode).toEqual({ present: true, version: "16.1" });
    expect(facts?.tools.docker).toEqual({ present: false });
    expect(facts?.tools.git).toEqual({ present: true, version: "2.39.5" });
  });

  it.each([
    ["Windows", "Microsoft Windows [Version 10.0.22631.4460]", "Windows 11", "10.0.22631.4460"],
    [
      "MINGW64_NT-10.0-19045",
      "Microsoft Windows [Version 10.0.19045.5131]",
      "Windows 10",
      "10.0.19045.5131",
    ],
    ["MSYS_NT-10.0-26100", "10.0.26100", "Windows 11", "10.0.26100"],
  ])("reads a Windows worker reported as %s", (system, windows, name, version) => {
    const facts = parseFacts(
      report({
        system,
        release: "10",
        machine: "AMD64",
        linux: null,
        mac: null,
        windows,
        tools: {
          xcode: null,
          msvc: "17.11.5",
          docker: "Docker version 27.2.0, build 3ab4256",
          node: "v22.11.0",
          python: "Python 3.12.7",
          git: "git version 2.47.0.windows.2",
        },
      }),
      AT,
    );
    expect(facts?.os).toEqual({ name, version });
    expect(facts?.arch).toBe("x86_64");
    expect(facts?.tools.msvc).toEqual({ present: true, version: "17.11.5" });
    expect(facts?.tools.git).toEqual({ present: true, version: "2.47.0" });
  });

  it("reads MSVC from the compiler's banner", () => {
    const facts = parseFacts(
      report({
        system: "Windows",
        machine: "ARM64",
        tools: { msvc: "Microsoft (R) C/C++ Optimizing Compiler Version 19.41.34120 for ARM64" },
      }),
      AT,
    );
    expect(facts?.tools.msvc).toEqual({ present: true, version: "19.41.34120" });
    expect(facts?.arch).toBe("arm64");
  });

  it("keeps a tool whose version it cannot read as present, and a fact that failed as unknown", () => {
    const facts = parseFacts(
      report({
        system: "Linux",
        machine: null,
        linux: 'NAME="Arch Linux"\nBUILD_ID=rolling\n',
        tools: { docker: "podman", node: 3, git: null },
      }),
      AT,
    );
    expect(facts?.os).toEqual({ name: "Arch Linux", version: null });
    expect(facts?.arch).toBeNull();
    expect(facts?.tools).toEqual({
      docker: { present: true, version: null },
      git: { present: false },
    });
  });

  it("reports nothing without a readable FACTS line", () => {
    expect(parseFacts("DEPLOYED version=1", AT)).toBeUndefined();
    expect(parseFacts("FACTS {not json", AT)).toBeUndefined();
    expect(parseFacts("FACTS [1, 2]", AT)).toBeUndefined();
  });
});

describe("normalizeLabels", () => {
  it("trims each label, drops empty ones, and keeps the first of any that differ only in case", () => {
    expect(normalizeLabels(["  gpu ", "", "GPU", "big   disk", "x".repeat(60)])).toEqual([
      "gpu",
      "big disk",
      "x".repeat(40),
    ]);
  });
});

const RESOURCES = {
  load: [0.5, 0.75, 1.25],
  cpus: 8,
  memory: { total: 16 * 1024 ** 3, available: 4 * 1024 ** 3 },
  disk: { total: 200 * 1024 ** 3, free: 30 * 1024 ** 3 },
  io_pressure: 35.25,
};

describe("parseFacts resources", () => {
  it("reads the load average, memory, disk, and IO pressure a worker reports", () => {
    const facts = parseFacts(report({ system: "Linux", tools: {}, resources: RESOURCES }), AT);
    expect(facts?.resources).toEqual({
      cpu: { load: { oneMinute: 0.5, fiveMinutes: 0.75, fifteenMinutes: 1.25 }, cores: 8 },
      memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 },
      disk: { totalBytes: 200 * 1024 ** 3, freeBytes: 30 * 1024 ** 3 },
      ioPressure: 35.25,
    });
  });

  it("leaves out a reading the worker could not take or sent malformed", () => {
    const facts = parseFacts(
      report({
        system: "Windows",
        tools: {},
        resources: {
          cpus: 4,
          memory: { total: 0, available: 0 },
          disk: { total: 10, free: 20 },
          io_pressure: 150,
        },
      }),
      AT,
    );
    expect(facts?.resources).toEqual({ cpu: null, memory: null, disk: null, ioPressure: null });
  });

  it("reads IO pressure from 0 to 100 percent and drops any other value", () => {
    const pressure = (value: unknown) =>
      parseFacts(report({ system: "Linux", tools: {}, resources: { io_pressure: value } }), AT)
        ?.resources?.ioPressure;
    expect(pressure(0)).toBe(0);
    expect(pressure(100)).toBe(100);
    expect(pressure(100.5)).toBeNull();
    expect(pressure(-1)).toBeNull();
    expect(pressure("12")).toBeNull();
  });

  it("reads a report with no resources, as an older probe sends, as none reported", () => {
    const facts = parseFacts(report({ system: "Linux", tools: {} }), AT);
    expect(facts?.resources).toEqual({ cpu: null, memory: null, disk: null, ioPressure: null });
  });
});

describe("resourceReadings", () => {
  const now = Date.parse(AT) + 10 * 60 * 1000;
  const facts = parseFacts(
    report({ system: "Linux", tools: {}, resources: RESOURCES }),
    AT,
  ) as WorkerFacts;

  it("gives each value with its used percent and when it was reported", () => {
    const readings = resourceReadings(facts, now);
    expect(readings.cpu).toEqual({
      available: true,
      at: AT,
      value: { load: { oneMinute: 0.5, fiveMinutes: 0.75, fifteenMinutes: 1.25 }, cores: 8 },
    });
    expect(readings.memory).toEqual({
      available: true,
      at: AT,
      value: { usedPercent: 75, totalBytes: 16 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 },
    });
    expect(readings.disk).toEqual({
      available: true,
      at: AT,
      value: { usedPercent: 85, totalBytes: 200 * 1024 ** 3, freeBytes: 30 * 1024 ** 3 },
    });
    expect(resourcesText(readings)).toBe(
      `load average 0.50 (1 min), 0.75 (5 min), 1.25 (15 min) on 8 cores (reported ${AT}); memory 75% used, 4.0 GiB available of 16.0 GiB (reported ${AT}); disk 85% used, 30.0 GiB free of 200.0 GiB (reported ${AT})`,
    );
  });

  it("shows no value for an offline worker", () => {
    const readings = resourceReadings(facts, now, { offline: true });
    for (const reading of Object.values(readings)) {
      expect(reading).toEqual({ available: false, reason: "offline", lastReportAt: AT });
    }
    expect(resourcesText(readings)).toBe(
      "load average unavailable (the worker is offline); memory unavailable (the worker is offline); disk unavailable (the worker is offline)",
    );
  });

  it("shows no value once the last report is too old", () => {
    const readings = resourceReadings(facts, Date.parse(AT) + RESOURCES_STALE_MS + 1);
    expect(readings.disk).toEqual({ available: false, reason: "stale", lastReportAt: AT });
    expect(resourcesText(readings)).toContain(`disk unavailable (no report since ${AT})`);
  });

  it("shows a reading the worker could not take as unavailable, not zero", () => {
    const partial: WorkerFacts = {
      ...facts,
      resources: { cpu: null, memory: facts.resources?.memory ?? null, disk: null },
    };
    const readings = resourceReadings(partial, now);
    expect(readings.memory.available).toBe(true);
    expect(readings.disk).toEqual({ available: false, reason: "failed", lastReportAt: AT });
    expect(resourcesText(readings)).toContain(
      `disk unavailable (the worker could not read it in its report at ${AT})`,
    );
  });

  it("shows not reported for a worker with no facts, or facts stored without resources", () => {
    const older: WorkerFacts = { at: facts.at, os: facts.os, arch: facts.arch, tools: {} };
    for (const each of [null, older]) {
      const readings = resourceReadings(each, now);
      expect(readings.cpu).toEqual({
        available: false,
        reason: "never",
        lastReportAt: null,
      });
    }
  });
});

describe("facts.py on macOS", () => {
  it("reads memory from vm_stat output longer than a tool's version line", () => {
    const bin = mkdtempSync(join(tmpdir(), "facts-mac-"));
    try {
      writeFileSync(join(bin, "sysctl"), "#!/bin/sh\necho 17179869184\n", { mode: 0o755 });
      // Real vm_stat output runs well past 300 characters, and the counters used come late in it.
      const stats = [
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
        "Pages active:                             301234.",
        "Pages wired down:                         150000.",
        "Pages purgeable:                           12000.",
        '"Translation faults":                  912345678.',
        "Pages copy-on-write:                    23456789.",
        "Pages zero filled:                     345678901.",
        "Pages reactivated:                       1234567.",
        "Pages purged:                             654321.",
        "File-backed pages:                        200000.",
        "Anonymous pages:                          250000.",
        "Pages stored in compressor:               100000.",
        "Pages occupied by compressor:              50000.",
        "Pages free:                               100000.",
        "Pages inactive:                           150000.",
        "Pages speculative:                         10000.",
      ].join("\n");
      expect(stats.length).toBeGreaterThan(300);
      writeFileSync(join(bin, "vm_stat"), `#!/bin/sh\ncat <<'OUT'\n${stats}\nOUT\n`, {
        mode: 0o755,
      });
      const probe = fileURLToPath(new URL("../../templates/worker/facts.py", import.meta.url));
      const output = execFileSync(
        "python3",
        [
          "-c",
          "import platform, sys; platform.system = lambda: 'Darwin'; exec(compile(open(sys.argv[1]).read(), sys.argv[1], 'exec'))",
          probe,
        ],
        { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } },
      );
      expect(parseFacts(output, AT)?.resources?.memory).toEqual({
        totalBytes: 17179869184,
        availableBytes: (100000 + 150000 + 10000) * 16384,
      });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("parseFacts addresses", () => {
  it("keeps a worker's non-loopback, non-link-local addresses, IPv4 first", () => {
    const facts = parseFacts(
      report({
        system: "Linux",
        tools: {},
        addresses: [
          "127.0.0.1",
          "2001:db8::5",
          "192.0.2.20",
          "::1",
          "169.254.10.4",
          "fe80::1c2b:3aff:fe4d:5e6f%eth0",
          "FE80::1",
          "198.51.100.7",
          "192.0.2.20",
          "not an address",
          7,
        ],
      }),
      AT,
    );
    expect(facts?.addresses).toEqual(["192.0.2.20", "198.51.100.7", "2001:db8::5"]);
  });

  it("compares IPv6 addresses by value, however they are written", () => {
    const facts = parseFacts(
      report({
        system: "Linux",
        tools: {},
        addresses: [
          "0:0:0:0:0:0:0:1",
          "0000::1",
          "FE80:0:0:0:0:0:0:1",
          "::ffff:127.0.0.1",
          "::ffff:169.254.1.1",
          "2001:DB8:0:0:0:0:0:5",
          "2001:db8::5",
          // 7.240.0.1 is outside 127/8, though its mapped form starts with 7f.
          "::ffff:7.240.0.1",
        ],
      }),
      AT,
    );
    expect(facts?.addresses).toEqual(["2001:db8::5", "::ffff:7f0:1"]);
  });

  it("reads a report without addresses, as an older probe sends, or with a failed read, as none reported", () => {
    expect(parseFacts(report({ system: "Linux", tools: {} }), AT)?.addresses).toBeUndefined();
    expect(
      parseFacts(report({ system: "Linux", tools: {}, addresses: null }), AT)?.addresses,
    ).toBeUndefined();
  });
});

/** facts.py's output with platform.system faked, the given scripts first on PATH, and prelude run first. */
function runProbe(system: string, scripts: Record<string, string>, prelude = ""): string {
  const bin = mkdtempSync(join(tmpdir(), "facts-addresses-"));
  try {
    for (const [name, body] of Object.entries(scripts)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const probe = fileURLToPath(new URL("../../templates/worker/facts.py", import.meta.url));
    return execFileSync(
      "python3",
      [
        "-c",
        `import platform, sys; platform.system = lambda: '${system}'; ${prelude}exec(compile(open(sys.argv[1]).read(), sys.argv[1], 'exec'))`,
        probe,
      ],
      { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } },
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

function printing(lines: readonly string[]): string {
  return `cat <<'OUT'\n${lines.join("\n")}\nOUT`;
}

describe("facts.py addresses", () => {
  it("reads a Linux worker's addresses from ip", () => {
    const output = runProbe("Linux", {
      ip: printing([
        "1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever",
        "1: lo    inet6 ::1/128 scope host noprefixroute \\       valid_lft forever preferred_lft forever",
        "2: eth0    inet 192.0.2.20/24 brd 192.0.2.255 scope global dynamic eth0\\       valid_lft 80000sec",
        "2: eth0    inet6 fe80::1c2b:3aff:fe4d:5e6f/64 scope link \\       valid_lft forever",
        "3: wg0    inet 198.51.100.7/32 scope global wg0\\       valid_lft forever",
        "3: wg0    inet6 2001:db8::5/128 scope global \\       valid_lft forever",
      ]),
    });
    expect(parseFacts(output, AT)?.addresses).toEqual([
      "192.0.2.20",
      "198.51.100.7",
      "2001:db8::5",
    ]);
  });

  it("reads a Windows worker's addresses whatever language ipconfig writes in", () => {
    const output = runProbe("Windows", {
      ipconfig: printing([
        "Ethernet-Adapter Ethernet:",
        "   Verbindungsspezifisches DNS-Suffix:",
        "   IPv6-Adresse. . . . . . . . . . . : 2001:db8::5",
        "   Verbindungslokale IPv6-Adresse  . : fe80::1c2b:3aff:fe4d:5e6f%12",
        "   IPv4-Adresse  . . . . . . . . . . : 192.0.2.20",
        "   Subnetzmaske  . . . . . . . . . . : 255.255.255.0",
        "   Standardgateway . . . . . . . . . : 192.0.2.1",
      ]),
      powershell: printing([
        "2001:db8::5",
        "fe80::1c2b:3aff:fe4d:5e6f%12",
        "::1",
        "192.0.2.20",
        "127.0.0.1",
      ]),
    });
    expect(parseFacts(output, AT)?.addresses).toEqual(["192.0.2.20", "2001:db8::5"]);
  });

  it("asks the resolver for a Windows worker's addresses when PowerShell cannot list them", () => {
    const output = runProbe(
      "Windows",
      { powershell: "exit 1" },
      "import socket; socket.getaddrinfo = lambda host, port: [(2, 1, 6, '', ('192.0.2.30', 0)), (23, 1, 6, '', ('2001:db8::7', 0, 0, 0))]; ",
    );
    expect(parseFacts(output, AT)?.addresses).toEqual(["192.0.2.30", "2001:db8::7"]);
  });
});
