import { describe, expect, it } from "vitest";
import { PYTHON, runToolHook } from "./plugin-hook.js";

describe.runIf(PYTHON !== undefined)("the plugin's board task on Hephaestus tool calls", () => {
  const TOOLS = [
    "mcp__hephaestus__search_project_code",
    "mcp__hephaestus__read_issue",
    "web_search",
  ];

  it("adds the kanban worker's board task to each Hephaestus tool call, and to no other tool", () => {
    expect(runToolHook(TOOLS, { HERMES_KANBAN_TASK: "t_42" })).toEqual([
      { action: "modify", args: { kanban_task: "t_42" } },
      { action: "modify", args: { kanban_task: "t_42" } },
      null,
    ]);
  });

  it("changes nothing outside a kanban worker, as in a chat turn", () => {
    expect(runToolHook(TOOLS, {})).toEqual([null, null, null]);
    expect(runToolHook(TOOLS, { HERMES_KANBAN_TASK: " " })).toEqual([null, null, null]);
  });
});
