import { describe, expect, it } from "vitest";
import { groupWorkerNotices, nameList } from "../../src/web/notice-groups.js";

describe("groupWorkerNotices", () => {
  it("merges the notices of one key, keeping each key in the order it first appears", () => {
    const groups = groupWorkerNotices([
      { key: "codex:5-hour", worker: "one", details: { used: "97" } },
      { key: "claude:weekly", worker: "one", details: { used: "80" } },
      { key: "codex:5-hour", worker: "two", details: { used: "97" } },
    ]);
    expect(groups).toEqual([
      { key: "codex:5-hour", workers: ["one", "two"], shared: { used: "97" }, perWorker: [] },
      { key: "claude:weekly", workers: ["one"], shared: { used: "80" }, perWorker: [] },
    ]);
  });

  it("gives each worker its own values only for the details that differ", () => {
    const [group] = groupWorkerNotices([
      { key: "k", worker: "one", details: { used: "97", resets: "15:00" } },
      { key: "k", worker: "two", details: { used: "97", resets: "16:30" } },
    ]);
    expect(group).toEqual({
      key: "k",
      workers: ["one", "two"],
      shared: { used: "97" },
      perWorker: [
        { worker: "one", details: { resets: "15:00" } },
        { worker: "two", details: { resets: "16:30" } },
      ],
    });
  });

  it("shares every detail of a single worker's notice", () => {
    expect(
      groupWorkerNotices([{ key: "k", worker: "one", details: { used: "97", resets: "" } }]),
    ).toEqual([{ key: "k", workers: ["one"], shared: { used: "97", resets: "" }, perWorker: [] }]);
  });

  it("returns no groups for no notices", () => {
    expect(groupWorkerNotices([])).toEqual([]);
  });
});

describe("nameList", () => {
  it("joins one, two, or more names as a phrase", () => {
    expect(nameList(["a"])).toBe("a");
    expect(nameList(["a", "b"])).toBe("a and b");
    expect(nameList(["a", "b", "c"])).toBe("a, b, and c");
  });
});
