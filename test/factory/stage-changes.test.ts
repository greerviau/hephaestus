import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PIPELINE = join(dirname(fileURLToPath(import.meta.url)), "../../src/factory/pipeline.ts");

/** The pipeline's `changeStage` method, up to the next private method, and the code around it. */
function split(source: string): { method: string; rest: string } {
  const start = source.indexOf("  private async changeStage(");
  if (start < 0) return { method: "", rest: source };
  const end = source.indexOf("\n  private ", start + 1);
  return { method: source.slice(start, end), rest: source.slice(0, start) + source.slice(end) };
}

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

describe("pipeline stage changes", () => {
  const { method, rest } = split(readFileSync(PIPELINE, "utf8"));

  it("change a task's stage only in changeStage, which moves the board task too", () => {
    expect(count(method, /\.transition\(/g)).toBe(1);
    expect(count(method, /\.enqueue\(/g)).toBe(1);
    expect(count(rest, /\.transition\(/g)).toBe(0);
    expect(count(rest, /tasks\.enqueue\(/g)).toBe(0);
    expect(count(rest, /\.mirror\(|mirrorHandBack/g)).toBe(0);
    expect(count(rest, /\.setStage\(/g)).toBe(0);
  });

  it("send the owner's escalation notice only from changeStage, with its text written once", () => {
    expect(count(method, /"escalation"/g)).toBe(1);
    expect(count(rest, /"escalation"/g)).toBe(0);
    expect(count(rest, /needs you: /g)).toBe(1);
  });
});
