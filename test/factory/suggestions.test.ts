import { describe, expect, it } from "vitest";
import { Screener, SCREENER_CALL_LIMIT } from "../../src/factory/screener.js";
import {
  SUGGESTION_TIMEOUT_MS,
  Suggestions,
  issueTextHash,
} from "../../src/factory/suggestions.js";
import { GitHubRateLimitError } from "../../src/factory/github.js";
import { Intake, WAITING_TOP_SQL, waitsOnTriage } from "../../src/factory/intake.js";
import { HermesTimeoutError, type HermesRun } from "../../src/hermes/cli.js";
import { harness, intakeBoard, type Harness } from "./harness.js";

const SUGGESTION = {
  verdict: "admit" as const,
  reason: "The crash is real.",
  size: "S" as const,
  urgency: "high" as const,
  urgency_reason: "Merges fail.",
  related: [],
  duplicates: [],
  summary: "Guard the merge.",
  addressed_to_agent: false,
};

type Behavior = "submit" | "silent" | "timeout" | "limit" | "crash" | "late" | "rateLimited";

/**
 * A Hermes that stands in for `hermes -p screener chat -q`: it acts through the same Screener the
 * MCP server uses, so a run's calls and submission land where a real run's would.
 */
function fakeHermes(screener: Screener): {
  run: HermesRun;
  calls: { args: string[]; timeoutMs: number | undefined }[];
  behave: Behavior[];
  /** Resolves the run in progress, for a test that holds one open. */
  hold: boolean;
  /** Stands for a factory Hermes without a screener profile, where runs wait. */
  off: boolean;
  release: () => void;
} {
  const fake = {
    calls: [] as { args: string[]; timeoutMs: number | undefined }[],
    behave: [] as Behavior[],
    hold: false,
    off: false,
    release: (): void => undefined,
    run: (async (args, options) => {
      fake.calls.push({ args, timeoutMs: options?.timeoutMs });
      if (fake.hold) {
        await new Promise<void>((resolve) => {
          fake.release = resolve;
        });
      }
      const behavior = fake.behave.shift() ?? "submit";
      if (behavior === "timeout") throw new HermesTimeoutError("hermes -p screener timed out");
      if (behavior === "late") {
        screener.charge();
        screener.scope({});
        screener.submit(SUGGESTION);
        throw new HermesTimeoutError("hermes -p screener timed out");
      }
      if (behavior === "crash") throw new Error("hermes -p screener failed: model refused");
      if (behavior === "rateLimited") {
        // A read GitHub's rate limit stopped, as the MCP server marks it, and then the run gives up.
        screener.charge();
        screener.scope({});
        screener.markRateLimited();
        return "GitHub would not answer, so I stopped.";
      }
      if (behavior === "limit") {
        for (let index = 0; index < SCREENER_CALL_LIMIT; index += 1) {
          screener.charge();
          try {
            screener.scope({});
          } catch {
            // The server refuses the call after the limit, as it would a real run's.
          }
        }
        return "Stopped.";
      }
      if (behavior === "submit") {
        screener.charge();
        screener.scope({});
        screener.submit(SUGGESTION);
      }
      return "Done.";
    }) as HermesRun,
  };
  return fake;
}

function setUp(configure?: Parameters<typeof harness>[0]): {
  h: Harness;
  screener: Screener;
  hermes: ReturnType<typeof fakeHermes>;
  suggestions: Suggestions;
} {
  const h = harness(configure);
  const screener = new Screener({ db: h.db, tasks: h.tasks, intake: h.intake });
  const hermes = fakeHermes(screener);
  const suggestions = new Suggestions({
    db: h.db,
    intake: h.intake,
    github: h.github,
    screener,
    config: () => h.config,
    hermes: () => (hermes.off ? undefined : hermes.run),
    pause: h.pipeline.pause,
  });
  return { h, screener, hermes, suggestions };
}

/** An outside issue as GitHub lists it, which the next poll reads. */
function open(
  h: Harness,
  number: number,
  updatedAt: string,
  title = `Issue ${String(number)}`,
): void {
  h.github.issues.set(number, {
    number,
    title,
    body: "Body",
    author: "stranger",
    state: "OPEN",
    updatedAt,
  });
}

async function poll(h: Harness, suggestions: Suggestions): Promise<void> {
  await h.intake.poll();
  await suggestions.sweep();
}

const runsFor = (hermes: ReturnType<typeof fakeHermes>): string[] =>
  hermes.calls.map((call) => call.args.join(" "));

describe("Suggestions", () => {
  it("runs the screener once for a new outside issue, in a fresh one-shot session with a 5-minute timeout", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");

    await poll(h, suggestions);
    await poll(h, suggestions);

    expect(runsFor(hermes)).toEqual(["-p screener chat -q Check issue octo/app#7."]);
    expect(hermes.calls[0]?.timeoutMs).toBe(SUGGESTION_TIMEOUT_MS);
    expect(SUGGESTION_TIMEOUT_MS).toBe(300_000);
    expect(screener.suggestion("octo/app", 7)?.verdict).toBe("admit");
    expect(suggestions.state("octo/app", 7).kind).toBe("ready");
  });

  it("runs no screener while the factory is paused, and runs the queued issue after resume", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    h.pipeline.pause.setPaused(true);

    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(0);
    expect(suggestions.state("octo/app", 7).kind).toBe("reading");

    h.pipeline.pause.setPaused(false);
    await poll(h, suggestions);
    expect(runsFor(hermes)).toEqual(["-p screener chat -q Check issue octo/app#7."]);
  });

  it("starts no screener when a pause lands during the run's read of the issue, and runs it after resume", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    h.pipeline.pause.setPaused(true);
    await poll(h, suggestions);
    h.pipeline.pause.setPaused(false);
    const readIssue = h.github.readIssue.bind(h.github);
    let pauseOnRead = true;
    h.github.readIssue = async (repo, number) => {
      const read = await readIssue(repo, number);
      if (pauseOnRead) h.pipeline.pause.setProjectPaused("octo/app", true);
      return read;
    };

    await suggestions.drain();
    expect(hermes.calls).toHaveLength(0);
    expect(suggestions.state("octo/app", 7).kind).toBe("reading");

    pauseOnRead = false;
    h.pipeline.pause.setProjectPaused("octo/app", false);
    await suggestions.drain();
    expect(runsFor(hermes)).toEqual(["-p screener chat -q Check issue octo/app#7."]);
  });

  it("holds a paused project's screener runs and still runs another project's", async () => {
    const { h, hermes, suggestions } = setUp((config) => {
      config.projects["octo/lib"] = { policy: { preset: "standard", overrides: {} } };
    });
    const body =
      "## Problem\n\nTwo modules build it.\n\n## Acceptance criteria\n\n1. One module builds it.";
    const app = await h.intake.fileFinding("octo/app", "Design drift", "Built twice", body);
    const lib = await h.intake.fileFinding("octo/lib", "Design drift", "Read twice", body);
    h.pipeline.pause.setProjectPaused("octo/app", true);

    await suggestions.sweep();
    expect(runsFor(hermes)).toEqual([
      `-p screener chat -q Check issue octo/lib#${String(lib.number)}.`,
    ]);

    h.pipeline.pause.setProjectPaused("octo/app", false);
    await suggestions.sweep();
    expect(runsFor(hermes).slice(1)).toEqual([
      `-p screener chat -q Check issue octo/app#${String(app.number)}.`,
    ]);
  });

  it("runs the screener for an audit finding that waits for the owner", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    const finding = await h.intake.fileFinding(
      "octo/app",
      "Design drift",
      "Branch name built twice",
      "## Problem\n\nTwo modules build it.\n\n## Acceptance criteria\n\n1. One module builds it.",
    );

    await suggestions.sweep();

    expect(runsFor(hermes)).toEqual([
      `-p screener chat -q Check issue octo/app#${String(finding.number)}.`,
    ]);
    expect(screener.suggestion("octo/app", finding.number)?.verdict).toBe("admit");
  });

  it("runs again after a new comment, and not after a change that leaves the text as it was", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);

    // A label or assignee change moves updatedAt and nothing else.
    open(h, 7, "2026-11-25T11:00:00Z");
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(1);
    // One read when the issue appeared, one as its run started, and one after the change.
    expect(h.github.reads).toEqual([7, 7, 7]);

    h.github.comments.push({ repo: "octo/app", number: 7, body: "It crashes on main too." });
    open(h, 7, "2026-11-25T12:00:00Z");
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(2);

    // Nothing moved, so the issue is not read again.
    await poll(h, suggestions);
    expect(h.github.reads).toEqual([7, 7, 7, 7, 7]);
  });

  it("runs once per issue, oldest first, one at a time across the factory", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 9, "2026-11-25T10:00:00Z");
    h.setClock(Date.parse("2026-11-25T08:00:00Z"));
    await h.intake.poll();
    open(h, 7, "2026-11-25T10:00:00Z");
    h.setClock(Date.parse("2026-11-25T09:00:00Z"));
    await h.intake.poll();
    hermes.hold = true;

    const sweep = suggestions.sweep();
    await new Promise((resolve) => setImmediate(resolve));
    expect(hermes.calls).toHaveLength(1);
    expect(runsFor(hermes)).toEqual(["-p screener chat -q Check issue octo/app#9."]);
    expect(suggestions.state("octo/app", 9).kind).toBe("reading");
    expect(suggestions.state("octo/app", 7).kind).toBe("reading");
    hermes.hold = false;
    hermes.release();
    await sweep;

    expect(runsFor(hermes)).toEqual([
      "-p screener chat -q Check issue octo/app#9.",
      "-p screener chat -q Check issue octo/app#7.",
    ]);
  });

  it("leaves the suggestion failed with the reason on a timeout, the call limit, a run without a suggestion, or an error", async () => {
    const reasons: Record<Exclude<Behavior, "submit">, RegExp> = {
      timeout: /took longer than 5 minutes/,
      late: /took longer than 5 minutes/,
      limit: /limit of 30 tool calls/,
      silent: /ended without a suggestion/,
      crash: /model refused/,
      rateLimited: /GitHub's API rate limit stopped the run's reads/,
    };
    for (const [behavior, reason] of Object.entries(reasons)) {
      const { h, hermes, suggestions, screener } = setUp();
      hermes.behave.push(behavior as Behavior);
      open(h, 7, "2026-11-25T10:00:00Z");

      await poll(h, suggestions);

      const state = suggestions.state("octo/app", 7);
      expect(state.kind, behavior).toBe("failed");
      expect(state.kind === "failed" ? state.reason : "", behavior).toMatch(reason);
      const runs = h.db.prepare("SELECT id FROM screener_runs").all() as { id: number }[];
      expect(runs).toHaveLength(1);
      expect(screener.run(runs[0]?.id ?? 0)).toMatchObject({ outcome: "failed" });
      expect(screener.run(runs[0]?.id ?? 0)?.durationMs).toBeGreaterThanOrEqual(0);

      // Nothing retries it until the issue changes.
      await poll(h, suggestions);
      expect(hermes.calls, behavior).toHaveLength(1);
      open(h, 7, "2026-11-25T11:00:00Z");
      (h.github.issues.get(7) as { body: string }).body = "Steps: merge.";
      await poll(h, suggestions);
      expect(hermes.calls, behavior).toHaveLength(2);
      expect(suggestions.state("octo/app", 7).kind).toBe("ready");
    }
  });

  it("says GitHub's rate limit stopped the issue's read when it did, and runs no screener", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await h.intake.poll();
    h.github.readFailure = new GitHubRateLimitError("gh: API rate limit exceeded");

    await suggestions.sweep();
    await suggestions.suggestAgain("octo/app", 7);

    const state = suggestions.state("octo/app", 7);
    expect(state.kind).toBe("failed");
    expect(state.kind === "failed" ? state.reason : "").toMatch(
      /GitHub's API rate limit was reached, so Hephaestus could not read the issue/,
    );
    expect(hermes.calls).toHaveLength(0);
  });

  it("keeps the owner's request made while the issue's run is going, and runs it after", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await h.intake.poll();
    hermes.hold = true;
    const sweep = suggestions.sweep();
    await new Promise((resolve) => setImmediate(resolve));
    expect(hermes.calls).toHaveLength(1);
    expect(suggestions.state("octo/app", 7).kind).toBe("reading");

    const again = suggestions.suggestAgain("octo/app", 7);
    hermes.hold = false;
    hermes.release();
    await Promise.all([sweep, again]);

    expect(hermes.calls).toHaveLength(2);
  });

  it("does not run an issue again after a restart cut its run off, and shows why", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await h.intake.poll();
    hermes.hold = true;
    void suggestions.sweep();
    await new Promise((resolve) => setImmediate(resolve));

    // A new service on the same database, as after a restart.
    const restarted = new Suggestions({
      db: h.db,
      intake: h.intake,
      github: h.github,
      screener,
      config: () => h.config,
      hermes: () => hermes.run,
    });
    restarted.recover();
    hermes.hold = false;
    await restarted.sweep();

    expect(hermes.calls).toHaveLength(1);
    const state = restarted.state("octo/app", 7);
    expect(state.kind === "failed" ? state.reason : "").toMatch(/stopped during the run/);
  });

  it("drops a queued run when the text goes back to what the suggestion was made from", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);
    hermes.off = true;

    open(h, 7, "2026-11-25T11:00:00Z");
    (h.github.issues.get(7) as { body: string }).body = "Edited.";
    await poll(h, suggestions);
    expect(suggestions.state("octo/app", 7).kind).toBe("stale");
    open(h, 7, "2026-11-25T12:00:00Z");
    await poll(h, suggestions);
    expect(suggestions.state("octo/app", 7).kind).toBe("ready");

    hermes.off = false;
    await suggestions.sweep();
    expect(hermes.calls).toHaveLength(1);
  });

  it("keeps the owner's request when the text goes back to what the suggestion was made from", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);
    hermes.off = true;

    await suggestions.suggestAgain("octo/app", 7);
    open(h, 7, "2026-11-25T11:00:00Z");
    await poll(h, suggestions);

    hermes.off = false;
    await suggestions.sweep();
    expect(hermes.calls).toHaveLength(2);
  });

  it("counts every comment in the text a suggestion is made from, past the first 100 read", () => {
    const issue = { title: "T", body: "B", commentCount: 100, comments: [] };
    expect(issueTextHash(issue)).not.toBe(issueTextHash({ ...issue, commentCount: 101 }));
  });

  it("reads and runs nothing for a project that is no longer in the config", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await h.intake.poll();
    delete h.config.projects["octo/app"];

    await suggestions.sweep();
    await suggestions.suggestAgain("octo/app", 7);

    expect(h.github.reads).toEqual([]);
    expect(hermes.calls).toEqual([]);
  });

  it("keeps a read that finished late from replacing a newer one", async () => {
    const { h, hermes, screener } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z", "First");
    await h.intake.poll();
    let release: () => void = () => undefined;
    let first = true;
    const github = {
      readIssue: async (repo: string, number: number) => {
        const detail = await h.github.readIssue(repo, number);
        if (first) {
          first = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return detail;
      },
    };
    const suggestions = new Suggestions({
      db: h.db,
      intake: h.intake,
      github,
      screener,
      config: () => h.config,
      hermes: () => hermes.run,
    });
    const slow = suggestions.sweep();
    await new Promise((resolve) => setImmediate(resolve));
    open(h, 7, "2026-11-25T11:00:00Z", "Second");
    await h.intake.poll();
    await suggestions.sweep();
    release();
    await slow;

    const hashes = h.db.prepare("SELECT text_hash FROM issues WHERE number = 7").get() as {
      text_hash: string;
    };
    expect(screener.suggestion("octo/app", 7)?.sourceHash).toBe(hashes.text_hash);
    expect(hermes.calls).toHaveLength(1);
  });

  it("runs again when the owner asks, even when nothing changed", async () => {
    const { h, hermes, suggestions } = setUp();
    hermes.behave.push("silent");
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);

    await suggestions.suggestAgain("octo/app", 7);

    expect(hermes.calls).toHaveLength(2);
    expect(suggestions.state("octo/app", 7).kind).toBe("ready");
  });

  it("shows a stored suggestion as out of date while a run for the issue's new text is queued", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);
    h.github.comments.push({ repo: "octo/app", number: 7, body: "More detail." });
    open(h, 7, "2026-11-25T11:00:00Z");
    hermes.hold = true;

    await h.intake.poll();
    const sweep = suggestions.sweep();
    await new Promise((resolve) => setImmediate(resolve));

    const state = suggestions.state("octo/app", 7);
    expect(state.kind).toBe("stale");
    expect(state.kind === "stale" ? state.suggestion : undefined).toEqual(
      screener.suggestion("octo/app", 7),
    );
    hermes.hold = false;
    hermes.release();
    await sweep;
    expect(suggestions.state("octo/app", 7).kind).toBe("ready");
  });

  it("starts no run while suggestions are off, and catches up once they are on", async () => {
    const { h, hermes, suggestions } = setUp((config) => {
      config.factory.suggestions = false;
    });
    open(h, 7, "2026-11-25T10:00:00Z");

    await poll(h, suggestions);
    await suggestions.suggestAgain("octo/app", 7);

    expect(hermes.calls).toEqual([]);
    expect(h.github.reads).toEqual([]);
    expect(suggestions.state("octo/app", 7).kind).toBe("off");

    h.config.factory.suggestions = true;
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(1);
  });

  it("runs nothing for an issue that no longer waits for the owner", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await h.intake.poll();
    await h.intake.reject("octo/app", 7);

    await suggestions.sweep();

    expect(hermes.calls).toEqual([]);
  });

  it("marks the issue Asked once the owner's question is posted, until someone else comments", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);
    const url = await h.github.commentOnIssue("octo/app", 7, "Which branch?");
    await suggestions.recordQuestion("octo/app", 7, url);

    const asked = suggestions.state("octo/app", 7);
    expect(asked.kind).toBe("asked");
    expect(asked.kind === "asked" ? asked.questionUrl : "").toBe(url);
    expect(h.intake.issue("octo/app", 7)?.state).toBe("awaiting-owner");

    // The question itself moves updatedAt; it starts no run and keeps the mark.
    open(h, 7, "2026-11-25T11:00:00Z");
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(1);
    expect(suggestions.state("octo/app", 7).kind).toBe("asked");

    h.github.comments.push({ repo: "octo/app", number: 7, body: "On main." });
    open(h, 7, "2026-11-25T12:00:00Z");
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(2);
    expect(suggestions.state("octo/app", 7).kind).toBe("ready");
  });

  it("sees an answer to the owner's question past the first 100 comments GitHub gives", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    for (let index = 0; index < 100; index += 1) {
      h.github.comments.push({ repo: "octo/app", number: 7, body: `Comment ${String(index)}` });
    }
    await poll(h, suggestions);
    const url = await h.github.commentOnIssue("octo/app", 7, "Which branch?");
    await suggestions.recordQuestion("octo/app", 7, url);

    open(h, 7, "2026-11-25T11:00:00Z");
    await poll(h, suggestions);
    expect(suggestions.state("octo/app", 7).kind).toBe("asked");

    h.github.comments.push({ repo: "octo/app", number: 7, body: "On main." });
    open(h, 7, "2026-11-25T12:00:00Z");
    await poll(h, suggestions);
    expect(suggestions.state("octo/app", 7).kind).toBe("ready");
    expect(hermes.calls).toHaveLength(2);
  });

  it("keeps a question posted while a sweep was reading the issue", async () => {
    const { h, hermes, screener } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    let release: () => void = () => undefined;
    let hold = false;
    const github = {
      readIssue: async (repo: string, number: number) => {
        const detail = await h.github.readIssue(repo, number);
        if (hold) {
          hold = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return detail;
      },
    };
    const suggestions = new Suggestions({
      db: h.db,
      intake: h.intake,
      github,
      screener,
      config: () => h.config,
      hermes: () => hermes.run,
    });
    await poll(h, suggestions);
    h.github.comments.push({ repo: "octo/app", number: 7, body: "Earlier comment." });
    open(h, 7, "2026-11-25T11:00:00Z");
    await h.intake.poll();
    hold = true;
    const slow = suggestions.sweep();
    await new Promise((resolve) => setImmediate(resolve));

    const url = await h.github.commentOnIssue("octo/app", 7, "Which branch?");
    await suggestions.recordQuestion("octo/app", 7, url);
    release();
    await slow;

    expect(suggestions.state("octo/app", 7).kind).toBe("asked");
  });

  it("shows Reading for an asked issue whose owner asked for a new suggestion", async () => {
    const { h, hermes, suggestions } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);
    const url = await h.github.commentOnIssue("octo/app", 7, "Which branch?");
    await suggestions.recordQuestion("octo/app", 7, url);
    hermes.off = true;

    await suggestions.suggestAgain("octo/app", 7);

    expect(suggestions.state("octo/app", 7).kind).toBe("reading");
  });

  it("starts no run while the factory Hermes has no screener, and runs it once there is one", async () => {
    const h = harness();
    const screener = new Screener({ db: h.db, tasks: h.tasks, intake: h.intake });
    const hermes = fakeHermes(screener);
    let ready = false;
    const suggestions = new Suggestions({
      db: h.db,
      intake: h.intake,
      github: h.github,
      screener,
      config: () => h.config,
      hermes: () => (ready ? hermes.run : undefined),
    });
    open(h, 7, "2026-11-25T10:00:00Z");

    await poll(h, suggestions);
    expect(hermes.calls).toEqual([]);
    expect(suggestions.state("octo/app", 7).kind).toBe("reading");

    ready = true;
    await suggestions.sweep();
    expect(hermes.calls).toHaveLength(1);
  });
});

describe("Suggestions for issue trees", () => {
  /** Issue 1 holds 2, which holds 3, and octo/other#6, which is in no factory project. */
  async function tree(h: Harness, suggestions: Suggestions): Promise<void> {
    h.github.add({ number: 1, title: "Epic", body: "The goal." });
    h.github.add({ number: 2, title: "Part", body: "Part body", parent: 1 });
    h.github.add({ number: 3, title: "Step", body: "Step body", parent: 2 });
    h.github.addIn("octo/other", {
      number: 6,
      title: "Outside part",
      body: "Outside body",
      parent: 1,
    });
    await poll(h, suggestions);
  }

  const TREE_RUN = "-p screener chat -q Check issue octo/app#1 and its sub-issues.";

  it("runs the screener once for a waiting tree, on its top issue, with every issue's title and body", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    await tree(h, suggestions);
    await poll(h, suggestions);

    expect(runsFor(hermes)).toEqual([TREE_RUN]);
    const run = screener.latestRun("octo/app", 1);
    expect(
      run?.tree.map((member) => [
        `${member.repo}#${String(member.number)}`,
        `${member.parent.repo}#${String(member.parent.number)}`,
        member.depth,
        member.title,
        member.body,
      ]),
    ).toEqual([
      ["octo/app#2", "octo/app#1", 1, "Part", "Part body"],
      ["octo/app#3", "octo/app#2", 2, "Step", "Step body"],
      ["octo/other#6", "octo/app#1", 1, "Outside part", "Outside body"],
    ]);
    expect(suggestions.state("octo/app", 1).kind).toBe("ready");
    expect(screener.latestRun("octo/app", 2)).toBeUndefined();
    expect(screener.latestRun("octo/app", 3)).toBeUndefined();
  });

  it("runs again for the tree when a sub-issue's text changes on GitHub or a sub-issue is added", async () => {
    const { h, hermes, suggestions } = setUp();
    await tree(h, suggestions);
    expect(hermes.calls).toHaveLength(1);

    const step = h.github.issues.get(3);
    if (step === undefined) throw new Error("no issue 3");
    step.body = "Step body, with detail";
    step.updatedAt = "2026-11-26T10:00:00Z";
    await poll(h, suggestions);
    expect(runsFor(hermes)).toEqual([TREE_RUN, TREE_RUN]);

    const outsidePart = h.github.elsewhere.get("octo/other#6");
    if (outsidePart === undefined) throw new Error("no octo/other#6");
    outsidePart.body = "Outside body, changed";
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(3);

    h.github.add({ number: 4, title: "Another part", parent: 1 });
    await poll(h, suggestions);
    expect(runsFor(hermes)).toEqual([TREE_RUN, TREE_RUN, TREE_RUN, TREE_RUN]);

    // Nothing changed, so nothing runs.
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(4);
  });

  it("leaves out an issue that heads a tree of its own under a sub-issue Hephaestus does not track", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    h.github.add({ number: 1, title: "Epic" });
    h.github.addIn("octo/other", { number: 6, title: "Outside part", parent: 1 });
    h.github.add({ number: 7, title: "Leaf", parent: { repo: "octo/other", number: 6 } });
    await poll(h, suggestions);
    await poll(h, suggestions);

    expect(runsFor(hermes).sort()).toEqual([
      TREE_RUN,
      "-p screener chat -q Check issue octo/app#7.",
    ]);
    expect(screener.latestRun("octo/app", 1)?.tree.map((member) => member.number)).toEqual([6]);
  });

  it("stops the tree at a sub-issue the owner rejected, so an issue added under it does not run the tree again", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    h.github.add({ number: 1, title: "Epic" });
    h.github.add({ number: 2, title: "Part", parent: 1 });
    h.github.add({ number: 9, title: "Step", parent: 2 });
    await poll(h, suggestions);
    await h.intake.reject("octo/app", 2, { comment: false, close: false });
    await poll(h, suggestions);
    const runs = hermes.calls.length;
    expect(
      screener
        .latestRun("octo/app", 1)
        ?.tree.map((member) => `${String(member.number)} ${member.status}`),
    ).toEqual(["2 rejected"]);

    h.github.add({ number: 3, title: "Late step", parent: 2 });
    await poll(h, suggestions);

    expect(runsFor(hermes).slice(runs)).toEqual(["-p screener chat -q Check issue octo/app#3."]);
  });

  it("suggests again for the whole tree when asked about a sub-issue in it", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    await tree(h, suggestions);

    await suggestions.suggestAgain("octo/app", 3);

    expect(runsFor(hermes)).toEqual([TREE_RUN, TREE_RUN]);
    expect(screener.latestRun("octo/app", 3)).toBeUndefined();
  });

  it("gives a run the whole of a large tree, and runs again when an issue past the 50th changes", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    h.github.add({ number: 1, title: "Epic" });
    for (let number = 2; number <= 53; number++) {
      h.github.add({ number, title: `Part ${String(number)}`, parent: 1 });
    }
    await poll(h, suggestions);
    expect(screener.latestRun("octo/app", 1)?.tree).toHaveLength(52);

    const last = h.github.issues.get(53);
    if (last === undefined) throw new Error("no issue 53");
    last.body = "Now with detail.";
    last.updatedAt = "2026-11-26T10:00:00Z";
    await poll(h, suggestions);
    expect(hermes.calls).toHaveLength(2);
  });

  it("runs nothing for a sub-issue of a tree while the owner's admission of it is under way", async () => {
    const { h, hermes, screener } = setUp();
    // Issue 1 holds 2 and 5, and 2 holds 3 and 4; board tasks wait until the test lets them go.
    h.github.add({ number: 1, title: "Epic", body: "The goal." });
    h.github.add({ number: 2, title: "Part", body: "Part body", parent: 1 });
    h.github.add({ number: 3, title: "Step", body: "Step body", parent: 2 });
    h.github.add({ number: 4, title: "Other step", body: "Other body", parent: 2 });
    h.github.add({ number: 5, title: "Other part", body: "Other part body", parent: 1 });
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let created = 0;
    const intake = new Intake({
      db: h.db,
      tasks: h.tasks,
      github: h.github,
      config: () => h.config,
      board: intakeBoard(async () => {
        await held;
        created += 1;
        return `h${String(created)}`;
      }).board,
    });
    const suggestions = new Suggestions({
      db: h.db,
      intake,
      github: h.github,
      screener,
      config: () => h.config,
      hermes: () => hermes.run,
    });
    await intake.poll();
    await suggestions.sweep();
    expect(runsFor(hermes)).toEqual([TREE_RUN]);
    // A run queued for a sub-issue, as one queued while it headed a tree of its own.
    h.db
      .prepare("UPDATE issues SET suggest_queued_at = 'x' WHERE repo = 'octo/app' AND number = 4")
      .run();

    const admitting = intake.approve("octo/app", 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(created).toBe(0);
    for (const number of [1, 2, 3, 4, 5]) {
      const issue = intake.issue("octo/app", number);
      expect(issue === undefined ? undefined : waitsOnTriage(issue)).toBe(false);
    }
    expect(h.db.prepare(`SELECT number FROM issues WHERE ${WAITING_TOP_SQL}`).all()).toEqual([]);
    await suggestions.sweep();
    expect(runsFor(hermes)).toEqual([TREE_RUN]);

    release();
    expect((await admitting).map((task) => task.issueNumber).sort()).toEqual([3, 4, 5]);
    expect(intake.issue("octo/app", 2)).toMatchObject({ state: "admitted", taskId: null });
    await suggestions.sweep();
    expect(runsFor(hermes)).toEqual([TREE_RUN]);
    expect(
      h.db.prepare("SELECT suggest_queued_at AS queued FROM issues WHERE number = 4").get(),
    ).toEqual({ queued: null });
  });

  it("keeps the run of an issue without sub-issues as it was", async () => {
    const { h, hermes, suggestions, screener } = setUp();
    open(h, 7, "2026-11-25T10:00:00Z");
    await poll(h, suggestions);

    expect(runsFor(hermes)).toEqual(["-p screener chat -q Check issue octo/app#7."]);
    expect(screener.latestRun("octo/app", 7)?.tree).toEqual([]);
    expect(screener.suggestion("octo/app", 7)?.sourceHash).toBe(
      issueTextHash(await h.github.readIssue("octo/app", 7)),
    );
  });
});
