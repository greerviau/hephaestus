import { describe, expect, it } from "vitest";
import { normalizeLabels, parseFacts } from "../../src/workers/facts.js";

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
