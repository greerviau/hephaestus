import { describe, expect, it, vi } from "vitest";
import { harness } from "./harness.js";

/** Issue 1 holds 2 and 4; 2 holds 3; 4 is in another repo and holds 5. */
async function tree(): Promise<ReturnType<typeof harness>> {
  const h = harness();
  h.github.add({ number: 1, title: "Epic" });
  h.github.add({ number: 2, title: "Part", parent: 1 });
  h.github.add({ number: 3, title: "Step", parent: 2 });
  h.github.addIn("octo/other", { number: 4, title: "Outside part", parent: 1 });
  h.github.addIn("octo/other", {
    number: 5,
    title: "Outside step",
    parent: { repo: "octo/other", number: 4 },
  });
  await h.intake.poll();
  return h;
}

function readsPerIssue(calls: readonly (readonly unknown[])[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [repo, number] of calls) {
    const key = `${String(repo)}#${String(number)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

describe("Issue tree walk", () => {
  it("reads each issue's children once when it lists a tree's leaves", async () => {
    const h = await tree();
    const children = vi.spyOn(h.intake, "children");

    const leaves = h.intake.leaves("octo/app", 1);

    expect(leaves.map((leaf) => `${leaf.repo}#${String(leaf.number)}`)).toEqual([
      "octo/app#3",
      "octo/other#5",
    ]);
    expect(Math.max(...readsPerIssue(children.mock.calls).values())).toBe(1);
  });

  it("reads each issue's children at most once when it walks a waiting tree", async () => {
    const h = await tree();
    const children = vi.spyOn(h.intake, "children");

    h.intake.tree("octo/app", 1);

    expect(Math.max(...readsPerIssue(children.mock.calls).values())).toBe(1);
  });
});
