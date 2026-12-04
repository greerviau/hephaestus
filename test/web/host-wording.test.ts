import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** The dashboard's sources, and the checks whose errors its pages show. */
function pageSources(): string[] {
  const web = join("src", "web");
  return [
    ...readdirSync(web)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(web, name)),
    join("src", "config", "document.ts"),
    // Its refusals show on the planning model page.
    join("src", "hermes", "factory-model.ts"),
  ];
}

describe("the dashboard's name for the machine it runs on", () => {
  it("says the host, never the Hephaestus host", () => {
    // Comments may name it in full; only text a page or an error shows counts.
    const named = pageSources().flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, index) =>
          /Hephaestus host/.test(line) && !/^\s*(?:\/\/|\/\*\*|\*)/.test(line)
            ? [`${path}:${String(index + 1)}`]
            : [],
        ),
    );

    expect(named).toEqual([]);
  });
});
