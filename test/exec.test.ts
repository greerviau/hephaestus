import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecError, commandRunner, exec, runSync, start, stop } from "../src/exec.js";

const IGNORES_TERM = "trap '' TERM; while :; do sleep 1; done";

describe("exec", () => {
  it("kills a child that ignores SIGTERM once its timeout and grace have passed", async () => {
    const started = Date.now();
    const error = await exec("sh", ["-c", IGNORES_TERM], {
      timeoutMs: 200,
      killAfterMs: 300,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExecError);
    expect((error as ExecError).timedOut).toBe(true);
    expect((error as ExecError).signal).toBe("SIGKILL");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("stops a child that runs past its timeout with SIGTERM", async () => {
    const error = await exec("sleep", ["5"], { timeoutMs: 200 }).catch((caught: unknown) => caught);
    expect((error as ExecError).timedOut).toBe(true);
    expect((error as ExecError).signal).toBe("SIGTERM");
  });

  it("writes its input to the child's stdin", async () => {
    expect((await exec("cat", [], { input: "secret text" })).stdout).toBe("secret text");
  });

  it("stops a child whose output passes the buffer limit", async () => {
    const error = await exec("sh", ["-c", "head -c 4096 /dev/zero"], { maxBuffer: 1024 }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExecError);
    expect((error as ExecError).message).toMatch(/maxBuffer/);
  });

  it("reports the exit status and stderr of a failed child", async () => {
    const error = await exec("sh", ["-c", "echo oops >&2; exit 3"]).catch(
      (caught: unknown) => caught,
    );
    expect((error as ExecError).code).toBe(3);
    expect((error as ExecError).stderr).toBe("oops\n");
    expect((error as ExecError).timedOut).toBe(false);
  });

  it("runs git and gh with no credential prompt", async () => {
    expect((await exec("sh", ["-c", "echo $GIT_TERMINAL_PROMPT"])).stdout).toBe("0\n");
  });
});

describe("commandRunner", () => {
  it("writes the input to the command's stdin, byte for byte, however large", async () => {
    // Bytes that are not valid text, and more than a pipe holds, so a short or lossy write shows.
    const bytes = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) % 256;
    const payload = JSON.stringify({ message: "Attach b.png", content: bytes.toString("base64") });
    const echoed = await commandRunner("cat", ["-"], undefined, undefined, payload);
    expect(echoed).toBe(payload);
    expect(
      Buffer.from((JSON.parse(echoed) as { content: string }).content, "base64").equals(bytes),
    ).toBe(true);
  });

  it("leaves stdin empty when there is no input, and still reports a command's failure", async () => {
    expect(await commandRunner("cat", ["-"])).toBe("");
    await expect(
      commandRunner("sh", ["-c", "cat >/dev/null; echo no >&2; exit 3"], undefined, undefined, "x"),
    ).rejects.toThrow(/failed: no/);
    // A command that exits without reading its input must not turn into a write error.
    await expect(
      commandRunner("true", [], undefined, undefined, "x".repeat(1 << 20)),
    ).resolves.toBe("");
  });
  it("names the command and quotes its stderr when it fails", async () => {
    await expect(commandRunner("sh", ["-c", "echo denied >&2; exit 1"])).rejects.toThrow(
      "sh -c echo denied >&2; exit 1 failed: denied",
    );
  });
});

describe("start and stop", () => {
  it("kills a streaming child that ignores SIGTERM", async () => {
    const child = start("sh", ["-c", IGNORES_TERM]);
    child.stdin.end();
    const exited = new Promise<NodeJS.Signals | null>((resolve) => {
      child.on("exit", (_code, signal) => {
        resolve(signal);
      });
    });
    // Give the shell time to set its trap.
    await new Promise((resolve) => setTimeout(resolve, 200));
    stop(child, 200);
    expect(await exited).toBe("SIGKILL");
  });
});

describe("runSync", () => {
  it("returns the status and output, and the error of a command that cannot start", () => {
    expect(runSync("sh", ["-c", "echo hi; exit 2"])).toEqual({
      status: 2,
      stdout: "hi\n",
      stderr: "",
    });
    expect(runSync("/no/such/command", []).error).toBeDefined();
  });
});

describe("child processes", () => {
  it("are started only by the exec module", () => {
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          path.endsWith(".ts") &&
          /from "node:child_process"/.test(readFileSync(path, "utf8"))
        )
          importers.push(path);
      }
    };
    walk("src");
    expect(importers).toEqual([join("src", "exec.ts")]);
  });
});
