import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("setup thread tables", () => {
  it("are queried only by SetupThreads, besides the schema", () => {
    const readers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          path.endsWith(".ts") &&
          /\bsetup_(threads|turns|waits)\b/.test(readFileSync(path, "utf8"))
        )
          readers.push(path);
      }
    };
    walk("src");
    expect(readers.sort()).toEqual([
      join("src", "store.ts"),
      join("src", "workers", "setup-threads.ts"),
    ]);
  });
});
