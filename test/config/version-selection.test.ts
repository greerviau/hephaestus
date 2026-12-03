import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "src");

// A version picked by state out of every version parses each document to return one row.
const PICK_BY_STATE =
  /\.list\(\)\s*\.(?:find|filter)\(\s*\(?\s*\w+\s*\)?\s*=>[^;]*?\.state\s*[!=]==/g;

describe("config version selection", () => {
  it("leaves picking a version by state to the config store", () => {
    const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && file !== join("config", "store.ts"),
    );
    const found = sources.flatMap((file) =>
      [...readFileSync(join(SRC, file), "utf8").matchAll(PICK_BY_STATE)].map(
        (match) => `${file}: ${match[0]}`,
      ),
    );

    expect(found).toEqual([]);
  });
});
