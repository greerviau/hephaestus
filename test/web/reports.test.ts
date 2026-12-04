import { afterEach, describe, expect, it } from "vitest";
import { makeSchedule, parseConversation } from "../../src/factory/reports.js";
import { ZONE_COOKIE } from "../../src/web/times.js";
import { NOW, ROLE_NAME, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

const CHANNEL = "slack:C0123ABCD";

/** A form that makes a changelog of octo/app at 09:00 in Berlin, posted to CHANNEL; days are added. */
const CHANGELOG: Record<string, string> = {
  type: "changelog",
  scope: "octo/app",
  window: "",
  time: "09:00",
  time_zone: "Europe/Berlin",
  platform: "slack",
  chat: "C0123ABCD",
};

function post(
  path: string,
  fields: Record<string, string>,
  days: string[] = [],
): Promise<Response> {
  if (dashboard === undefined) throw new Error("not started");
  const body = new URLSearchParams(fields);
  for (const day of days) body.append("days", day);
  return fetch(`${dashboard.base}${path}`, {
    method: "POST",
    headers: { cookie: dashboard.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    redirect: "manual",
  });
}

describe("Reports tab", () => {
  it("lists every report with its type, scope, schedule, time zone, and channel, including the chat's", async () => {
    dashboard = await startDashboard();
    dashboard.reports.create(
      parseConversation("slack:C0123ABCD:1700000000.000100"),
      { kind: "chart", metric: "merges_per_day" },
      makeSchedule({
        days: ["mon", "tue", "wed", "thu", "fri"],
        time: "09:00",
        timeZone: "Europe/Berlin",
      }),
    );
    dashboard.reports.create(
      parseConversation("discord:123456789012345678"),
      { kind: "changelog", allProjects: true },
      makeSchedule({ time: "18:30", timeZone: "UTC" }),
    );
    const { status, html } = await dashboard.get("/settings/reports");
    expect(status).toBe(200);
    expect(html).toContain('<a href="/settings/reports" aria-current="page">Reports</a>');
    expect(html).toContain(
      'Chart: merges per day</a><span class="subline">all projects &middot; every weekday (Monday to Friday) at 09:00 &middot; Europe/Berlin &middot; posts to Slack C0123ABCD:1700000000.000100 &middot; next <time datetime="2026-11-26T08:00:00.000Z"',
    );
    expect(html).toContain(
      'Changelog of merged PRs</a><span class="subline">all projects &middot; every day at 18:30 &middot; UTC &middot; posts to Discord 123456789012345678',
    );
    expect(html).toContain('href="/settings/reports/new"');
    expect(html).toContain('popovertarget="delete-report-1"');
    expect(html).not.toMatch(ROLE_NAME);
  });

  it("says when there are no reports", async () => {
    dashboard = await startDashboard();
    const { html } = await dashboard.get("/settings/reports");
    expect(html).toContain("No scheduled reports.");
  });

  it("starts a new report's time zone at the viewer's and offers every factory project", async () => {
    dashboard = await startDashboard();
    const response = await fetch(`${dashboard.base}/settings/reports/new`, {
      headers: { cookie: `${dashboard.cookie}; ${ZONE_COOKIE}=America%2FNew_York` },
    });
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('<h1 id="page-title">New report</h1>');
    expect(html).toMatch(
      /<input type="text" id="time_zone" name="time_zone" value="America\/New_York"/,
    );
    expect(html).toContain('<option value="" selected>All projects</option>');
    expect(html).toContain('<option value="octo/app">octo/app</option>');
    for (const type of ["factory_stats", "usage_stats", "chart:review_rounds", "changelog"]) {
      expect(html).toContain(`<option value="${type}"`);
    }
    expect(html).not.toMatch(ROLE_NAME);
  });

  it("creates a report that the chat's list_reports then lists", async () => {
    dashboard = await startDashboard();
    const response = await post("/settings/reports/new", CHANGELOG, ["mon", "fri"]);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/reports?notice=created");
    const [report] = dashboard.reports.list(parseConversation(CHANNEL));
    expect(report).toMatchObject({
      request: { kind: "changelog", repo: "octo/app" },
      schedule: { days: ["mon", "fri"], time: "09:00", timeZone: "Europe/Berlin" },
      conversation: { platform: "slack", chat: "C0123ABCD" },
      nextRunAt: "2026-11-27T08:00:00.000Z",
    });
    expect((await dashboard.get("/settings/reports?notice=created")).html).toContain(
      "Report created",
    );
  });

  it("covers every project with a changelog when no project is picked", async () => {
    dashboard = await startDashboard();
    await post("/settings/reports/new", { ...CHANGELOG, scope: "" });
    expect(dashboard.reports.all()[0]?.request).toEqual({ kind: "changelog", allProjects: true });
  });

  it("refuses an invalid schedule, says why, keeps what was typed, and saves nothing", async () => {
    dashboard = await startDashboard();
    const cases: [Record<string, string>, string][] = [
      [{ time: "25:00" }, "&quot;25:00&quot; is not a time of day."],
      [{ time_zone: "Mars/Olympus" }, "&quot;Mars/Olympus&quot; is not a time zone."],
      [{ window: "forever" }, "window &quot;forever&quot; is not valid"],
      [{ chat: "not-a-channel" }, "is not a Slack conversation address."],
      [{ type: "chart:nothing" }, "Pick a report type."],
    ];
    for (const [change, reason] of cases) {
      const response = await post("/settings/reports/new", { ...CHANGELOG, ...change }, ["tue"]);
      const html = await response.text();
      expect(response.status, JSON.stringify(change)).toBe(400);
      expect(html).toContain("Not saved");
      expect(html).toContain(reason);
      expect(html).toContain('<input type="checkbox" name="days" value="tue" checked>');
      if (change.type === undefined) {
        for (const value of Object.values(change)) expect(html).toContain(`value="${value}"`);
      }
    }
    expect(dashboard.reports.all()).toEqual([]);
  });

  it("edits a report's schedule, scope, and destination, and moves its next run", async () => {
    dashboard = await startDashboard();
    const made = dashboard.reports.create(
      parseConversation(CHANNEL),
      { kind: "factory_stats" },
      makeSchedule({ time: "13:00", timeZone: "UTC" }),
    );
    const page = await dashboard.get(`/settings/reports/${String(made.id)}`);
    expect(page.status).toBe(200);
    expect(page.html).toContain('<option value="factory_stats" selected>');
    expect(page.html).toMatch(/name="time" value="13:00"/);
    const response = await post(
      `/settings/reports/${String(made.id)}`,
      {
        ...CHANGELOG,
        type: "factory_stats",
        time: "15:00",
        time_zone: "UTC",
        platform: "discord",
        chat: "123456789012345678",
      },
      ["wed"],
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/reports?notice=saved");
    expect(dashboard.reports.all()).toMatchObject([
      {
        id: made.id,
        request: { kind: "factory_stats", repo: "octo/app" },
        schedule: { days: ["wed"], time: "15:00", timeZone: "UTC" },
        conversation: { platform: "discord", chat: "123456789012345678" },
        nextRunAt: "2026-11-25T15:00:00.000Z",
      },
    ]);
    expect(dashboard.reports.list(parseConversation(CHANNEL))).toEqual([]);
  });

  it("refuses an invalid edit and keeps the report as it was", async () => {
    dashboard = await startDashboard();
    const made = dashboard.reports.create(
      parseConversation(CHANNEL),
      { kind: "factory_stats" },
      makeSchedule({ time: "13:00", timeZone: "UTC" }),
    );
    const response = await post(`/settings/reports/${String(made.id)}`, {
      ...CHANGELOG,
      time: "noon",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("&quot;noon&quot; is not a time of day.");
    expect(dashboard.reports.all()).toEqual([made]);
  });

  it("deletes a report after a confirm, so it no longer runs", async () => {
    dashboard = await startDashboard();
    const made = dashboard.reports.create(
      parseConversation(CHANNEL),
      { kind: "factory_stats" },
      makeSchedule({ time: "13:00", timeZone: "UTC" }),
    );
    const list = await dashboard.get("/settings/reports");
    expect(list.html).toContain(
      `<form method="post" action="/settings/reports/${String(made.id)}/delete">`,
    );
    expect(list.html).toContain("Delete report 1</h2>");
    const response = await dashboard.post(`/settings/reports/${String(made.id)}/delete`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/reports?notice=deleted");
    expect(dashboard.reports.all()).toEqual([]);
    expect((await dashboard.post(`/settings/reports/${String(made.id)}/delete`)).status).toBe(404);
  });

  it("shows a report whose last run failed with the error, and an edit clears it", async () => {
    dashboard = await startDashboard();
    const made = dashboard.reports.create(
      parseConversation(CHANNEL),
      { kind: "factory_stats" },
      makeSchedule({ time: "13:00", timeZone: "UTC" }),
    );
    // The fixture's clock stands still, so the run is made due by moving it back.
    dashboard.h.db
      .prepare("UPDATE scheduled_reports SET next_run_at = ? WHERE id = ?")
      .run(new Date(NOW - 60_000).toISOString(), made.id);
    dashboard.reports.setSender(() =>
      Promise.reject(new Error("Slack did not take the message: channel_not_found")),
    );
    await dashboard.reports.tick();
    const failed = (await dashboard.get("/settings/reports")).html;
    expect(failed).toContain('<span class="st t-bad">');
    expect(failed).toContain("Last run failed</span>");
    expect(failed).toContain(
      "last run: Posting failed: Slack did not take the message: channel_not_found",
    );
    await post(`/settings/reports/${String(made.id)}`, {
      ...CHANGELOG,
      type: "factory_stats",
      chat: "C0999ZZZZ",
    });
    const edited = (await dashboard.get("/settings/reports")).html;
    expect(edited).not.toContain("Last run failed");
    expect(edited).not.toContain("channel_not_found");
  });

  it("sends a form posted without scheduled reports back to the tab", async () => {
    dashboard = await startDashboard({ reports: undefined });
    const response = await post("/settings/reports/new", CHANGELOG);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/reports");
    expect((await dashboard.get("/settings/reports")).html).toContain(
      "This install has no scheduled reports.",
    );
  });

  it("answers a report that does not exist with not found", async () => {
    dashboard = await startDashboard();
    expect((await dashboard.get("/settings/reports/7")).status).toBe(404);
    expect((await post("/settings/reports/7", CHANGELOG)).status).toBe(404);
  });
});
