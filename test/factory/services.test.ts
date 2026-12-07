import { describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { GitHubRateLimitError } from "../../src/factory/github.js";
import { FactoryServices, type FactoryServicesOptions } from "../../src/factory/services.js";
import { harness } from "./harness.js";

function services(sources: Partial<FactoryServicesOptions> = {}): FactoryServices {
  const h = harness();
  return new FactoryServices({
    db: h.db,
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    store: new ConfigStore(h.db),
    events: h.events,
    now: () => new Date("2026-11-27T10:00:00Z"),
    ...sources,
  });
}

describe("FactoryServices", () => {
  it("says which service is not available when its source is not given", () => {
    const { require } = services().tools;
    expect(() => require("projectContext")).toThrow(/^Project context is not available\.$/);
    expect(() => require("projectCode")).toThrow(/^Project code is not available\.$/);
    expect(() => require("hotspots")).toThrow(/^Change history is not available\.$/);
  });

  it("gives a service whose source is given", () => {
    const { require } = services({
      projectDocs: {
        readme: () => Promise.resolve(undefined),
        docs: () => Promise.resolve([]),
        file: () => Promise.resolve(undefined),
      },
      projectCode: {
        contents: () => Promise.resolve(undefined),
        searchCode: () => Promise.resolve([]),
      },
      changeHistory: { recentChanges: () => Promise.resolve([]) },
    }).tools;
    expect(require("projectContext")).toBeDefined();
    expect(require("projectCode")).toBeDefined();
    expect(require("hotspots")).toBeDefined();
  });

  it("lets a role with no guard call any tool with its own arguments", () => {
    const guard = services().guard("lead");
    guard.charge();
    expect(guard.scope({ repo: "octo/app" }, "list_tasks")).toEqual({ repo: "octo/app" });
    expect(() => {
      guard.onError(new GitHubRateLimitError("rate limited"));
    }).not.toThrow();
  });

  it("charges and scopes the screener's calls to its open run, and marks a rate-limited read", () => {
    const built = services();
    const { screener } = built.tools;
    const guard = built.guard("screener");
    expect(() => guard.scope({}, "read_issue")).toThrow(/No screening run is open/);
    const id = screener.open("octo/app", 7);
    guard.charge();
    expect(guard.scope({}, "read_issue")).toMatchObject({ repo: "octo/app" });
    guard.onError(new Error("not found"));
    expect(screener.run(id)?.rateLimited).toBe(false);
    guard.onError(new Error("read failed", { cause: new GitHubRateLimitError("rate limited") }));
    expect(screener.run(id)).toMatchObject({ calls: 1, rateLimited: true });
  });

  it("charges and scopes the auditor's calls to its open run", () => {
    const built = services();
    const { audits } = built.tools;
    const guard = built.guard("auditor");
    const id = audits.open("octo/app", "friction", 3);
    guard.charge();
    guard.charge();
    expect(guard.scope({}, "get_change_hotspots")).toEqual({ repo: "octo/app" });
    expect(() => guard.scope({ repo: "octo/other" }, "read_ci_timings")).toThrow(
      /only about octo\/app/,
    );
    expect(audits.run(id)?.calls).toBe(2);
  });
});
