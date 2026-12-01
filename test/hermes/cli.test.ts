import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HermesTimeoutError, hermesRunner } from "../../src/hermes/cli.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hephaestus-hermes-cli-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("hermesRunner", () => {
  it("reports the error Hermes printed on stdout, without the install warning on stderr", async () => {
    const fake = join(dir, "hermes");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        'echo "⚠ install out of sync (pnpm: not installed or outdated)" >&2',
        'echo "Error: No distribution.yaml in /x."',
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(fake, 0o755);

    await expect(hermesRunner(fake, dir)(["profile", "install", "/x"])).rejects.toThrow(
      /No distribution\.yaml/,
    );
  });

  it("stops a command that runs past its timeout and says it timed out", async () => {
    const fake = join(dir, "hermes");
    writeFileSync(fake, "#!/bin/sh\nsleep 5\n");
    chmodSync(fake, 0o755);

    const started = Date.now();
    await expect(
      hermesRunner(fake, dir)(["-p", "screener", "chat", "-q", "x"], { timeoutMs: 200 }),
    ).rejects.toBeInstanceOf(HermesTimeoutError);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("kills a command that ignores the stop signal after a short grace", async () => {
    const fake = join(dir, "hermes");
    writeFileSync(fake, "#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 1; done\n");
    chmodSync(fake, 0o755);

    const started = Date.now();
    await expect(
      hermesRunner(fake, dir)(["chat"], { timeoutMs: 200, killAfterMs: 300 }),
    ).rejects.toBeInstanceOf(HermesTimeoutError);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("sets HERMES_HOME to the factory root", async () => {
    const fake = join(dir, "hermes");
    writeFileSync(fake, '#!/bin/sh\necho "$HERMES_HOME"\n');
    chmodSync(fake, 0o755);

    expect((await hermesRunner(fake, "/factory/root")(["x"])).trim()).toBe("/factory/root");
  });
});
