import { describe, expect, it } from "vitest";
import { median, percentile, plural, round } from "../../src/factory/numbers.js";

describe("median", () => {
  it("takes the middle value of an odd count, in any order", () => {
    expect(median([9, 1, 4])).toBe(4);
    expect(median([7])).toBe(7);
  });

  it("takes the mean of the two middle values of an even count", () => {
    expect(median([10, 1, 3, 2])).toBe(2.5);
    expect(median([4, 24])).toBe(14);
  });

  it("is null for no values", () => {
    expect(median([])).toBeNull();
  });

  it("leaves its input in its order", () => {
    const values = [3, 1, 2];
    median(values);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe("percentile", () => {
  it("takes the nearest-rank value, in any order", () => {
    const values = [10, 1, 3, 2];
    expect(percentile(values, 0.5)).toBe(2);
    expect(percentile(values, 0.75)).toBe(3);
    expect(percentile(values, 0.9)).toBe(10);
    expect(percentile(values, 1)).toBe(10);
    expect(values).toEqual([10, 1, 3, 2]);
  });

  it("takes the lowest value at 0 and the highest above 1, and is null for no values", () => {
    expect(percentile([5, 2], 0)).toBe(2);
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5, 2], 1.5)).toBe(5);
  });
});

describe("round and plural", () => {
  it("rounds to one place by default, or to the places asked for", () => {
    expect(round(2.25)).toBe(2.3);
    expect(round(0.123456, 4)).toBe(0.1235);
    expect(round(7.6, 0)).toBe(8);
  });

  it("counts one, none, and many, with a given plural", () => {
    expect(plural(1, "task")).toBe("1 task");
    expect(plural(0, "task")).toBe("0 tasks");
    expect(plural(3, "PR")).toBe("3 PRs");
    expect(plural(2, "entry", "entries")).toBe("2 entries");
  });
});
