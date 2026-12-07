import { describe, expect, it } from "vitest";
import { analytics } from "../../src/factory/analytics.js";
import { factoryStats } from "../../src/factory/stats.js";
import {
  TRANSITIONS,
  TaskStore,
  escalationDetail,
  escalationReason,
  gateDetail,
  readEscalation,
  readGateDetail,
} from "../../src/factory/tasks.js";
import { STAGES, type Stage } from "../../src/hermes/board.js";
import { openStore } from "../../src/store.js";

const NOW = new Date("2026-11-25T12:00:00Z");

/**
 * The shortest way from Admitted to the stage along TRANSITIONS, Admitted itself left out. It goes
 * through Escalated only on the way to Parked, so each walk is the plain run into its stage.
 */
function pathTo(to: Stage): Stage[] {
  const avoidEscalated = to !== "Escalated" && to !== "Parked";
  const before = new Map<Stage, Stage>();
  const queue: Stage[] = ["Admitted"];
  for (let stage = queue.shift(); stage !== undefined; stage = queue.shift()) {
    for (const next of TRANSITIONS[stage]) {
      if (next === "Admitted" || (avoidEscalated && next === "Escalated") || before.has(next))
        continue;
      before.set(next, stage);
      queue.push(next);
    }
  }
  const path: Stage[] = [];
  for (let stage: Stage | undefined = to; stage !== "Admitted"; stage = before.get(stage)) {
    if (stage === undefined) throw new Error(`No way from Admitted to ${to}.`);
    path.unshift(stage);
  }
  return path;
}

/** The detail the pipeline writes when it moves a task into the stage. */
function detailFor(stage: Stage): string {
  if (stage === "Reviewing") return gateDetail(5, "abc123", true);
  if (stage === "Merging") return gateDetail(5, "abc123", false);
  if (stage === "Escalated") return escalationDetail("lead", "the thread asked a question");
  return "moved";
}

interface Counted {
  prs: number;
  reviews: number;
  escalations: number;
  abandoned: number;
  completed: number;
}

const NONE: Counted = { prs: 0, reviews: 0, escalations: 0, abandoned: 0, completed: 0 };

/** What Analytics and stats count for a task walked the shortest way into each stage. */
const EXPECTED: Record<Stage, Counted> = {
  Admitted: NONE,
  Queued: NONE,
  Implementing: NONE,
  Reviewing: { ...NONE, prs: 1, reviews: 1 },
  Merging: { ...NONE, prs: 1 },
  Validating: { ...NONE, prs: 1 },
  Reverting: { ...NONE, prs: 1 },
  Escalated: { ...NONE, escalations: 1 },
  Parked: { ...NONE, escalations: 1 },
  Done: { ...NONE, completed: 1 },
  Abandoned: { ...NONE, abandoned: 1 },
};

describe("the task event log", () => {
  it.each(STAGES.map((stage) => [stage]))(
    "counts a task moved into %s where Analytics and stats should",
    (stage) => {
      const db = openStore(":memory:");
      const tasks = new TaskStore(db, () => new Date("2026-11-24T10:00:00Z"));
      const id = tasks.create({ repo: "octo/app", issueNumber: 1, title: "t" }).id;
      tasks.update(id, { startedAt: "2026-11-24T09:00:00.000Z" });
      for (const step of pathTo(stage)) tasks.transition(id, step, detailFor(step));

      const totals = analytics(db, { days: 7, now: NOW }).totals;
      const stats = factoryStats(db, { window: "7d", now: NOW });
      expect({
        prs: totals.prs,
        reviews: totals.reviews,
        escalations: totals.escalations,
        abandoned: totals.abandoned,
        completed: stats.completed,
      }).toEqual(EXPECTED[stage]);
      expect(stats.escalations.total).toBe(EXPECTED[stage].escalations);
      if (EXPECTED[stage].escalations > 0) {
        expect(stats.escalations.reasons[0]).toMatchObject({
          to: "lead",
          reason: "the thread asked a question",
        });
      }
    },
  );

  it("reads back the target and reason an escalation's detail was written with", () => {
    for (const to of ["owner", "lead"] as const) {
      const reason = "checks failed: lint\nsee the log";
      const detail = escalationDetail(to, reason);
      expect(readEscalation(detail)).toEqual({ to, reason });
      expect(escalationReason(detail)).toBe(reason);
    }
    expect(escalationDetail("owner", "x")).toBe("to the owner: x");
    expect(readEscalation("merged outside Hephaestus")).toBeUndefined();
    expect(escalationReason("merged outside Hephaestus")).toBe("merged outside Hephaestus");
  });

  it("reads back the PR, head, and review a gate detail was written with", () => {
    expect(gateDetail(12, "abc", true)).toBe("PR #12 at abc");
    expect(gateDetail(12, "abc", false)).toBe("PR #12 at abc; the policy needs no review");
    for (const reviewed of [true, false]) {
      expect(readGateDetail(gateDetail(12, "abc", reviewed))).toEqual({
        prNumber: 12,
        headSha: "abc",
        reviewed,
      });
    }
    expect(readGateDetail("approved at abc")).toBeUndefined();
  });
});
