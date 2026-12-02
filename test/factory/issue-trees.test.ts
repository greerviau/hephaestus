import { describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.js";

/** Issue 1 holds 2, which holds 3: a three-level tree. */
function threeLevels(h: Harness): void {
  h.github.add({ number: 1, title: "Epic", body: "The goal." });
  h.github.add({ number: 2, title: "Part", body: "One part.", parent: 1 });
  h.github.add({ number: 3, title: "Step", body: "One step.", parent: 2 });
}

describe("Intake reads issue links", () => {
  it("records each issue's parent and whether it is a container issue after one poll", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();

    expect(h.intake.issue("octo/app", 1)).toMatchObject({ parent: null, container: true });
    expect(h.intake.issue("octo/app", 2)).toMatchObject({
      parent: { repo: "octo/app", number: 1 },
      container: true,
    });
    expect(h.intake.issue("octo/app", 3)).toMatchObject({
      parent: { repo: "octo/app", number: 2 },
      container: false,
    });
  });

  it("keeps the links current as they change on GitHub", async () => {
    const h = harness();
    threeLevels(h);
    await h.intake.poll();

    h.github.move(3, null);
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 2)).toMatchObject({ container: false });
    expect(h.intake.issue("octo/app", 3)).toMatchObject({ parent: null });
  });

  it("gives intake the blockers GitHub lists for each issue", async () => {
    const h = harness();
    h.github.add({ number: 4, title: "First" });
    h.github.add({
      number: 5,
      title: "Second",
      blockedBy: [
        { repo: "octo/app", number: 4, state: "OPEN" },
        { repo: "octo/lib", number: 8, state: "CLOSED" },
      ],
    });
    await h.intake.poll();

    expect(h.intake.issue("octo/app", 5)?.blockedBy).toEqual([
      { repo: "octo/app", number: 4, state: "OPEN" },
      { repo: "octo/lib", number: 8, state: "CLOSED" },
    ]);
    expect(h.intake.issue("octo/app", 4)?.blockedBy).toEqual([]);

    // A link removed on GitHub is gone after the next poll.
    const second = h.github.issues.get(5);
    if (second !== undefined) second.blockedBy = [];
    await h.intake.poll();
    expect(h.intake.issue("octo/app", 5)?.blockedBy).toEqual([]);
  });
});
