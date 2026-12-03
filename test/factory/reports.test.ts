import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { REPORT_TOOLS } from "../../src/factory/chat-report-tools.js";
import { FactoryMcp, ROLE_TOOLS } from "../../src/factory/mcp.js";
import {
  LATE_RUN_MS,
  MAX_REPORTS_PER_CONVERSATION,
  ScheduledReports,
  hostTimeZone,
  makeSchedule,
  nextRun,
  parseConversation,
} from "../../src/factory/reports.js";
import { TaskStore } from "../../src/factory/tasks.js";
import { openStore } from "../../src/store.js";
import { sampleConfig } from "../config/fixtures.js";
import { harness } from "./harness.js";

const TOKENS = { communicator: "c-token", lead: "l-token", improver: "i-token" };
// A Sunday, so the first weekday run is Monday.
const SUNDAY = Date.parse("2026-11-29T10:00:00Z");
const SLACK_THREAD = "slack:C0123ABCD:1700000000.000100";

let server: Server | undefined;
const dirs: string[] = [];

afterEach(async () => {
  const running = server;
  if (running) await new Promise((resolve) => running.close(resolve));
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Listed {
  report_id: number;
  report: string;
  schedule: string;
  time_zone: string;
  next_run: string;
  posts_to: string;
  last_run: string | null;
  last_error: string | null;
}

type Body = Partial<Listed> & {
  error?: string;
  confirmation?: string;
  reports?: Listed[];
  deleted?: Listed;
};

interface Sent {
  platform: string;
  chat: string;
  text: string;
  attachments: boolean;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hephaestus-reports-"));
  dirs.push(dir);
  return dir;
}

async function start(): Promise<{
  db: ReturnType<typeof openStore>;
  reports: ScheduledReports;
  clock: { now: number };
  sent: Sent[];
  failSends: { left: number };
  call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; body: Body }>;
}> {
  const h = harness();
  const store = new ConfigStore(h.db);
  const first = store.createVersion({ document: sampleConfig(), author: "t", message: "first" });
  store.approve(first.id);
  store.markDeployed(first.id);
  const clock = { now: SUNDAY };
  const now = (): Date => new Date(clock.now);
  const reports = new ScheduledReports({ db: h.db, now, chartDir: scratch() });
  const sent: Sent[] = [];
  const failSends = { left: 0 };
  reports.setSender((platform, chat, text, attachments) => {
    if (failSends.left > 0) {
      failSends.left -= 1;
      return Promise.reject(new Error("Slack did not take the message: channel_not_found"));
    }
    sent.push({ platform, chat, text, attachments });
    return Promise.resolve();
  });
  const mcp = new FactoryMcp({
    db: h.db,
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    store,
    events: h.events,
    now,
    tokens: () => TOKENS,
    reports,
  });
  server = mcp.listen(0);
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${TOKENS.communicator}` } },
    }),
  );
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; body: Body }> => {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return {
      isError: result.isError === true,
      body: JSON.parse(result.content[0]?.text ?? "{}") as Body,
    };
  };
  return { db: h.db, reports, clock, sent, failSends, call };
}

const WEEKDAY_STATS = {
  conversation: SLACK_THREAD,
  report: "factory_stats",
  days: ["mon", "tue", "wed", "thu", "fri"],
  time: "09:00",
  time_zone: "Europe/Berlin",
};

describe("schedule_report", () => {
  it("is offered to the chat agent only", () => {
    for (const { name } of REPORT_TOOLS) {
      expect(ROLE_TOOLS.communicator).toContain(name);
      expect(ROLE_TOOLS.lead).not.toContain(name);
      expect(ROLE_TOOLS.improver).not.toContain(name);
    }
  });

  it("confirms a weekday schedule with its time zone and next run", async () => {
    const { call } = await start();
    const { isError, body } = await call("schedule_report", WEEKDAY_STATS);
    expect(isError).toBe(false);
    expect(body.confirmation).toBe(
      "Scheduled report 1: factory stats for the last 7d, posted here every weekday (Monday to Friday) at 09:00, Europe/Berlin time. Next run 2026-11-30 08:00 UTC.",
    );
    expect(body.time_zone).toBe("Europe/Berlin");
    expect(body.posts_to).toBe(SLACK_THREAD);
  });

  it("reads the time in the Hephaestus host's time zone when none is given, and says which", async () => {
    const { call } = await start();
    const { body } = await call("schedule_report", { ...WEEKDAY_STATS, time_zone: undefined });
    expect(body.time_zone).toBe(hostTimeZone());
    expect(body.confirmation).toContain(`at 09:00, ${hostTimeZone()} time`);
  });

  it("refuses a schedule, report, or address it cannot read, and saves nothing", async () => {
    const { call } = await start();
    const refusals: [Record<string, unknown>, RegExp][] = [
      [{ time: "9am" }, /not a time of day.*HH:MM/],
      [{ time: "24:00" }, /not a time of day/],
      [
        { time_zone: "Mars/Olympus" },
        /not a time zone.*IANA.*leave it out for the Hephaestus host's\./,
      ],
      [{ window: "forever" }, /window "forever" is not valid/],
      [{ report: "chart" }, /chart report needs a metric/],
      [{ metric: "merges_per_day" }, /Only a chart report takes a metric/],
      [{ conversation: "C0123ABCD" }, /not a conversation address/],
      [{ conversation: "slack:not-a-channel" }, /not a Slack conversation address/],
    ];
    for (const [change, message] of refusals) {
      const { isError, body } = await call("schedule_report", { ...WEEKDAY_STATS, ...change });
      expect(isError, JSON.stringify(change)).toBe(true);
      expect(body.error).toMatch(message);
    }
    expect((await call("list_reports", { conversation: SLACK_THREAD })).body.reports).toEqual([]);
  });
});

describe("schedule_report input", () => {
  it("reads a one-digit hour, no days as every day, and a zone in any case", async () => {
    const { call } = await start();
    const { body } = await call("schedule_report", {
      ...WEEKDAY_STATS,
      time: "9:05",
      days: [],
      time_zone: "utc",
    });
    expect(body.schedule).toBe("every day at 09:05, UTC time");
    expect(body.next_run).toBe("2026-11-30 09:05 UTC");
  });

  it("holds at most 20 reports in a channel", async () => {
    const { call } = await start();
    for (let n = 1; n <= MAX_REPORTS_PER_CONVERSATION; n += 1) {
      expect((await call("schedule_report", WEEKDAY_STATS)).isError).toBe(false);
    }
    const over = await call("schedule_report", {
      ...WEEKDAY_STATS,
      conversation: "slack:C0123ABCD",
    });
    expect(over.isError).toBe(true);
    expect(over.body.error).toMatch(/already has 20 scheduled reports/);
    expect(
      (await call("schedule_report", { ...WEEKDAY_STATS, conversation: "slack:C0999ZZZZ" }))
        .isError,
    ).toBe(false);
  });
});

describe("running scheduled reports", () => {
  it("posts a report at its time to the conversation it was made in, and again on the next day", async () => {
    const { call, clock, reports, sent } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    clock.now = Date.parse("2026-11-30T07:59:00Z");
    await reports.tick();
    expect(sent).toEqual([]);
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    await reports.tick();
    await reports.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      platform: "slack",
      chat: "C0123ABCD:1700000000.000100",
      attachments: false,
    });
    expect(sent[0]?.text).toMatch(/^Scheduled report 1: factory stats for the last 7d\n/);
    expect(sent[0]?.text).toContain("Tasks by stage");
    clock.now = Date.parse("2026-12-01T08:00:30Z");
    await reports.tick();
    expect(sent).toHaveLength(2);
  });

  it("posts a chart with its image attached", async () => {
    const { call, clock, reports, sent, db } = await start();
    const tasks = new TaskStore(db, () => new Date(clock.now));
    tasks.transition(
      tasks.create({ repo: "octo/app", issueNumber: 1, title: "a" }).id,
      "Queued",
      "queued",
    );
    await call("schedule_report", {
      ...WEEKDAY_STATS,
      report: "chart",
      metric: "tasks_by_stage",
    });
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    await reports.tick();
    expect(sent[0]?.attachments).toBe(true);
    expect(sent[0]?.text).toMatch(/\nMEDIA:\S+\.png$/);
  });

  it("posts a short error for a failed run, and the next run still posts", async () => {
    const { call, clock, reports, sent } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    vi.spyOn(reports, "render").mockImplementationOnce(() => {
      throw new Error("the stats could not be read");
    });
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    await reports.tick();
    expect(sent.map((each) => each.text)).toEqual([
      "Scheduled report 1: factory stats for the last 7d failed: the stats could not be read. It runs again at 2026-12-01 08:00 UTC.",
    ]);
    const listed = (await call("list_reports", { conversation: SLACK_THREAD })).body.reports;
    expect(listed?.[0]?.last_error).toBe("the stats could not be read");
    clock.now = Date.parse("2026-12-01T08:00:10Z");
    await reports.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain("Tasks by stage");
    expect(
      (await call("list_reports", { conversation: SLACK_THREAD })).body.reports?.[0]?.last_error,
    ).toBeNull();
  });

  it("records a post to a chat that is gone, still posts the other reports, and tries again next time", async () => {
    const { call, clock, reports, sent, failSends } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    await call("schedule_report", { ...WEEKDAY_STATS, conversation: "discord:123456789012345678" });
    failSends.left = 1;
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    await reports.tick();
    expect(sent.map((each) => each.platform)).toEqual(["discord"]);
    const listed = (await call("list_reports", { conversation: SLACK_THREAD })).body.reports;
    expect(listed?.[0]?.last_error).toMatch(/^Posting failed: .*channel_not_found/);
    expect(listed?.[0]?.next_run).toBe("2026-12-01 08:00 UTC");
    clock.now = Date.parse("2026-12-01T08:00:10Z");
    await reports.tick();
    expect(sent.map((each) => each.platform)).toEqual(["discord", "slack", "discord"]);
  });

  it("does not post a report deleted while an earlier report of the same pass is posting", async () => {
    const { call, clock, reports, sent } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    await call("schedule_report", WEEKDAY_STATS);
    let release = (): void => undefined;
    const posted: string[] = [];
    reports.setSender((_platform, _chat, text) => {
      posted.push(text.split("\n")[0] ?? "");
      return posted.length === 1
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
    });
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    const pass = reports.tick();
    await vi.waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    const deleted = await call("delete_report", { conversation: SLACK_THREAD, report_id: 2 });
    expect(deleted.isError).toBe(false);
    release();
    await pass;
    expect(posted).toEqual(["Scheduled report 1: factory stats for the last 7d"]);
    expect(sent).toEqual([]);
  });

  it("posts a run Hephaestus missed by less than an hour, and skips one missed by more", async () => {
    const { call, clock, reports, sent } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    clock.now = Date.parse("2026-11-30T08:00:00Z") + LATE_RUN_MS - 60_000;
    await reports.tick();
    expect(sent).toHaveLength(1);
    clock.now = Date.parse("2026-12-01T08:00:00Z") + LATE_RUN_MS + 60_000;
    await reports.tick();
    expect(sent).toHaveLength(1);
    const listed = (await call("list_reports", { conversation: SLACK_THREAD })).body.reports;
    expect(listed?.[0]?.next_run).toBe("2026-12-02 08:00 UTC");
  });

  it("waits with due reports until it can post", async () => {
    const db = openStore(":memory:");
    const clock = { now: SUNDAY };
    const reports = new ScheduledReports({ db, now: () => new Date(clock.now) });
    reports.create(
      parseConversation(SLACK_THREAD),
      { kind: "factory_stats" },
      makeSchedule({ time: "10:30", timeZone: "UTC" }),
    );
    clock.now = Date.parse("2026-11-29T10:30:10Z");
    await reports.tick();
    expect(db.prepare("SELECT next_run_at, last_run_at FROM scheduled_reports").get()).toEqual({
      next_run_at: "2026-11-29T10:30:00.000Z",
      last_run_at: null,
    });
    const sent: string[] = [];
    reports.setSender((_platform, chat, text) => {
      sent.push(`${chat} ${text.split("\n")[0] ?? ""}`);
      return Promise.resolve();
    });
    clock.now = Date.parse("2026-11-29T10:31:00Z");
    await reports.tick();
    expect(sent).toEqual([
      "C0123ABCD:1700000000.000100 Scheduled report 1: factory stats for the last 7d",
    ]);
    expect(db.prepare("SELECT next_run_at FROM scheduled_reports").get()).toEqual({
      next_run_at: "2026-11-30T10:30:00.000Z",
    });
    db.close();
  });

  it("posts no internal role name, even where an escalation or its reason names one", async () => {
    const { call, clock, reports, sent, db } = await start();
    const tasks = new TaskStore(db, () => new Date(clock.now));
    const escalate = (title: string, detail: string): void => {
      const id = tasks.create({ repo: "octo/app", issueNumber: tasks.list().length + 1, title }).id;
      tasks.transition(id, "Escalated", detail);
    };
    escalate("a", "to the lead: the implement thread asked a question");
    escalate("b", "to the owner: the lead's brief and the Communicator's note disagree");
    escalate("c", "to the improver: the communicator asked for a change");
    await call("schedule_report", WEEKDAY_STATS);
    vi.spyOn(reports, "render").mockImplementationOnce(() => {
      throw new Error("the lead could not be reached");
    });
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    await reports.tick();
    clock.now = Date.parse("2026-12-01T08:00:10Z");
    await reports.tick();
    expect(sent).toHaveLength(2);
    const posted = sent.map((each) => each.text).join("\n");
    expect(posted).toContain("could not be reached");
    expect(posted).toMatch(/- Escalations: 3 \(.*\)\./);
    expect(posted).toContain("1 to the owner");
    expect(posted).not.toMatch(/\b(lead|communicator|improver)\b/i);
  });

  it("keeps schedules and their next run across a restart", async () => {
    const path = join(scratch(), "state.db");
    const before = openStore(path);
    const clock = { now: SUNDAY };
    new ScheduledReports({ db: before, now: () => new Date(clock.now) }).create(
      parseConversation(SLACK_THREAD),
      { kind: "usage_stats", window: "24h" },
      makeSchedule({ days: ["mon"], time: "09:00", timeZone: "Europe/Berlin" }),
    );
    before.close();
    const after = openStore(path);
    const reports = new ScheduledReports({ db: after, now: () => new Date(clock.now) });
    const sent: string[] = [];
    reports.setSender((_platform, chat, text) => {
      sent.push(`${chat} ${text.split("\n")[0] ?? ""}`);
      return Promise.resolve();
    });
    expect(reports.list(parseConversation(SLACK_THREAD))).toHaveLength(1);
    clock.now = Date.parse("2026-11-30T08:00:05Z");
    await reports.tick();
    expect(sent).toEqual([
      "C0123ABCD:1700000000.000100 Scheduled report 1: usage and cost stats for the last 24h",
    ]);
    after.close();
  });
});

describe("list_reports and delete_report", () => {
  it("list a channel's reports, shared by its Slack threads, and not another channel's", async () => {
    const { call } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    await call("schedule_report", { ...WEEKDAY_STATS, conversation: "slack:C0999ZZZZ" });
    const sameChannel = await call("list_reports", {
      conversation: "slack:C0123ABCD:1700000999.000200",
    });
    expect(sameChannel.body.reports).toEqual([
      {
        report_id: 1,
        report: "factory stats for the last 7d",
        schedule: "every weekday (Monday to Friday) at 09:00, Europe/Berlin time",
        time_zone: "Europe/Berlin",
        next_run: "2026-11-30 08:00 UTC",
        posts_to: SLACK_THREAD,
        last_run: null,
        last_error: null,
      },
    ]);
    const other = await call("list_reports", { conversation: "slack:C0999ZZZZ" });
    expect(other.body.reports?.map((report: { report_id: number }) => report.report_id)).toEqual([
      2,
    ]);
    expect(
      (await call("list_reports", { conversation: "discord:123456789012345678" })).body,
    ).toEqual({
      reports: [],
    });
  });

  it("delete a channel's report so it no longer runs, and refuse one that does not exist or is another channel's", async () => {
    const { call, clock, reports, sent } = await start();
    await call("schedule_report", WEEKDAY_STATS);
    await call("schedule_report", { ...WEEKDAY_STATS, conversation: "slack:C0999ZZZZ" });
    const elsewhere = await call("delete_report", { conversation: SLACK_THREAD, report_id: 2 });
    expect(elsewhere.isError).toBe(true);
    expect(elsewhere.body.error).toMatch(/no scheduled report 2 in this channel/);
    const missing = await call("delete_report", { conversation: SLACK_THREAD, report_id: 9 });
    expect(missing.body.error).toMatch(/no scheduled report 9 in this channel/);
    const deleted = await call("delete_report", { conversation: SLACK_THREAD, report_id: 1 });
    expect(deleted.isError).toBe(false);
    expect(deleted.body.deleted?.report_id).toBe(1);
    expect((await call("list_reports", { conversation: SLACK_THREAD })).body.reports).toEqual([]);
    clock.now = Date.parse("2026-11-30T08:00:10Z");
    await reports.tick();
    expect(sent.map((each) => each.chat)).toEqual(["C0999ZZZZ"]);
  });
});

describe("nextRun", () => {
  it("runs a time a clock change skips an hour later, and a repeated time on its first pass", () => {
    const newYork = (time: string): ReturnType<typeof makeSchedule> =>
      makeSchedule({ time, timeZone: "America/New_York" });
    expect(
      new Date(nextRun(newYork("02:30"), Date.parse("2026-03-08T05:00:00Z"))).toISOString(),
    ).toBe("2026-03-08T07:30:00.000Z");
    expect(
      new Date(nextRun(newYork("01:30"), Date.parse("2026-11-01T04:00:00Z"))).toISOString(),
    ).toBe("2026-11-01T05:30:00.000Z");
    expect(
      new Date(nextRun(newYork("09:00"), Date.parse("2026-11-01T04:00:00Z"))).toISOString(),
    ).toBe("2026-11-01T14:00:00.000Z");
  });

  it("does the same around Europe's clock changes", () => {
    const berlin = makeSchedule({ time: "02:30", timeZone: "Europe/Berlin" });
    // 02:30 is skipped on 2026-03-29, so it runs at 03:30 CEST.
    expect(new Date(nextRun(berlin, Date.parse("2026-03-28T23:00:00Z"))).toISOString()).toBe(
      "2026-03-29T01:30:00.000Z",
    );
    // 02:30 comes twice on 2026-10-25; the first pass is 02:30 CEST.
    expect(new Date(nextRun(berlin, Date.parse("2026-10-24T22:00:00Z"))).toISOString()).toBe(
      "2026-10-25T00:30:00.000Z",
    );
    // After the first pass, the next run is the next day, not the second pass.
    expect(new Date(nextRun(berlin, Date.parse("2026-10-25T00:30:00Z"))).toISOString()).toBe(
      "2026-10-26T01:30:00.000Z",
    );
    const lordHowe = makeSchedule({ time: "02:15", timeZone: "Australia/Lord_Howe" });
    // Lord Howe moves its clock half an hour on 2026-10-04, so 02:15 runs at 02:45.
    expect(new Date(nextRun(lordHowe, Date.parse("2026-10-03T12:00:00Z"))).toISOString()).toBe(
      "2026-10-03T15:45:00.000Z",
    );
  });

  it("names every day, weekends, and chosen days in words", async () => {
    const { call } = await start();
    const schedules = [
      [undefined, "every day at 09:00"],
      [["sat", "sun"], "every Saturday and Sunday at 09:00"],
      [["fri", "mon"], "every Monday and Friday at 09:00"],
    ] as const;
    for (const [days, words] of schedules) {
      const { body } = await call("schedule_report", { ...WEEKDAY_STATS, days });
      expect(body.schedule).toBe(`${words}, Europe/Berlin time`);
    }
  });
});
