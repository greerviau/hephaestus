import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Messaging } from "../../src/messaging.js";
import { MAX_FORM_BYTES } from "../../src/web/http.js";
import { ROLE_NAME, startDashboard, type Dashboard } from "./dashboard.js";

const TOKEN = `${"M".repeat(24)}.${"G".repeat(6)}.${"x".repeat(27)}`;

let dashboard: Dashboard | undefined;
let root: string | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function withMessaging(
  sent: string[] = [],
  restart: () => Promise<void> = () => Promise.resolve(),
): Promise<Dashboard> {
  root = mkdtempSync(join(tmpdir(), "hephaestus-messaging-page-"));
  mkdirSync(join(root, "profiles", "communicator"), { recursive: true });
  const holder: { dashboard?: Dashboard } = {};
  const home = root;
  const messaging = new Messaging({
    root: home,
    run: (_args, options) => {
      sent.push(options?.input ?? "");
      return Promise.resolve("");
    },
    restartGateway: restart,
    get db() {
      if (holder.dashboard === undefined) throw new Error("not started");
      return holder.dashboard.h.db;
    },
    get tasks() {
      if (holder.dashboard === undefined) throw new Error("not started");
      return holder.dashboard.h.tasks;
    },
    dashboardUrl: () => "http://host:7700/",
  });
  holder.dashboard = await startDashboard({ messaging });
  return holder.dashboard;
}

/** A line of a platform menu that shows one of its full IDs. */
function info(label: string, value: string): string {
  return `<span class="menu-info"><span class="k">${label}</span> ${value}</span>`;
}

const DISCORD = {
  token: TOKEN,
  users: "284102345871466496",
  status: "1234567890123456789",
  read_all: "0",
  reads: "2234567890123456789",
};

describe("Chat page", () => {
  it("lists Discord and Telegram with a link to connect each, and never names the factory's roles", async () => {
    dashboard = await withMessaging();
    const { status, html } = await dashboard.get("/settings/chat");
    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Settings</h1>');
    expect(html).toContain('href="/settings/chat/connect/discord"');
    expect(html).toContain('href="/settings/chat/connect/telegram"');
    expect(html).toContain('href="/settings/chat/connect/slack"');
    expect(html).toContain("not connected");
    expect(html).toContain("Connect a platform first.");
    expect(html).not.toContain('<form method="post" action="/settings/chat/discord/connect"');
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toMatch(ROLE_NAME);
    expect((await dashboard.get("/messaging")).status).toBe(404);
  });

  it("gives Telegram a connect page of its own with the steps and the form", async () => {
    dashboard = await withMessaging();
    const { status, html } = await dashboard.get("/settings/chat/connect/telegram");
    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Connect Telegram</h1>');
    expect(html).toContain('<a href="/settings/chat">Chat</a>');
    expect(html).toContain(
      '<form class="form" method="post" action="/settings/chat/telegram/connect"',
    );
    expect(html).toContain('<input type="password" id="token" name="token"');
    expect(html).not.toContain('name="app_token"');
    expect(html).toContain(">Request chat ID (optional)</label>");
    for (const name of ["channel", "reads", "status", "alerts"]) {
      expect(html).toMatch(new RegExp(`name="${name}"(?![^>]* required)[^>]*>`));
    }
    expect(html).toContain('<input type="checkbox" name="read_all" value="1">');
    expect(html).toContain("Where to find these");
    expect(html.match(/<ol class="steps">.*?<\/ol>/s)?.[0].match(/<li>/g)).toHaveLength(3);
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toMatch(ROLE_NAME);
  });

  it("gives Slack no request channel to fill in, only an optional channel that needs no mention", async () => {
    dashboard = await withMessaging();
    const { status, html } = await dashboard.get("/settings/chat/connect/slack");
    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Connect Slack</h1>');
    expect(html).toContain(
      '<form class="form" method="post" action="/settings/chat/slack/connect"',
    );
    // Slack needs a second, app-level token, for Socket Mode.
    expect(html).toContain('<input type="password" id="app_token" name="app_token"');
    expect(html).not.toMatch(/request channel/i);
    expect(html).toContain(">No-mention channel ID (optional)</label>");
    for (const name of ["channel", "reads", "status", "alerts"]) {
      expect(html).toMatch(new RegExp(`name="${name}"(?![^>]* required)[^>]*>`));
    }
    // Two ways to let the bot read, one at a time, as on Discord.
    expect(html.match(/<input type="radio" name="read_all"/g)).toHaveLength(2);
    expect(html).toContain("only when mentioned");
    expect(html.match(/<ol class="steps">.*?<\/ol>/s)?.[0].match(/<li>/g)).toHaveLength(3);
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toMatch(ROLE_NAME);
  });

  it("asks for the files:read scope on Slack, so the bot can download the files people send", async () => {
    dashboard = await withMessaging();
    const { html } = await dashboard.get("/settings/chat/connect/slack");
    const steps = html.match(/<ol class="steps">.*?<\/ol>/s)?.[0] ?? "";
    // Slack answers 403 for a file's private URL when the bot token lacks files:read.
    expect(steps).toMatch(/bot scopes [^<]*\bfiles:read\b/);
    expect(steps).toMatch(/bot scopes [^<]*\bfiles:write\b/);
  });

  it("asks for the reactions:write scope on Slack, so the bot can show a task's state on its request", async () => {
    dashboard = await withMessaging();
    const { html } = await dashboard.get("/settings/chat/connect/slack");
    const steps = html.match(/<ol class="steps">.*?<\/ol>/s)?.[0] ?? "";
    expect(steps).toMatch(/bot scopes [^<]*\breactions:write\b/);
  });

  it("asks for the channels:read and groups:read scopes on Slack, so the bot can read a channel's topic and purpose", async () => {
    dashboard = await withMessaging();
    const { html } = await dashboard.get("/settings/chat/connect/slack");
    const steps = html.match(/<ol class="steps">.*?<\/ol>/s)?.[0] ?? "";
    // conversations.info needs channels:read for public channels and groups:read for private ones.
    expect(steps).toMatch(/bot scopes [^<]*\bchannels:read\b/);
    expect(steps).toMatch(/bot scopes [^<]*\bgroups:read\b/);
  });

  it("gives Discord no request channel, and one choice between listed channels and every channel", async () => {
    dashboard = await withMessaging();
    const { status, html } = await dashboard.get("/settings/chat/connect/discord");
    expect(status).toBe(200);
    expect(html).toContain('<h1 id="page-title">Connect Discord</h1>');
    expect(html).toContain(
      '<form class="form" method="post" action="/settings/chat/discord/connect"',
    );
    expect(html).not.toMatch(/request channel/i);
    expect(html).not.toContain('name="channel"');
    expect(html).not.toContain('type="checkbox"');
    // The status channel is where posts go, so it is the one channel Discord needs.
    expect(html).toMatch(/<input type="text" id="status" name="status"[^>]* required/);
    expect(html).toMatch(/name="alerts"(?![^>]* required)[^>]*>/);
    // Two ways to let the bot read, one at a time; the list hides while every channel is chosen.
    expect(html.match(/<input type="radio" name="read_all"/g)).toHaveLength(2);
    expect(html).toContain('<input type="radio" name="read_all" value="0" checked>');
    expect(html).toContain('<input type="radio" name="read_all" value="1">');
    expect(html).toMatch(/<div class="access-list">.*?name="reads"(?![^>]* required)/s);
    expect(html).toContain("only when mentioned");
    expect(html.match(/<ol class="steps">.*?<\/ol>/s)?.[0].match(/<li>/g)).toHaveLength(3);
    expect(html).not.toMatch(ROLE_NAME);
  });

  it("connects, shows the stored IDs, sends a test message, turns alerts on, and never shows the token", async () => {
    const sent: string[] = [];
    dashboard = await withMessaging(sent);
    const connected = await dashboard.post("/settings/chat/discord/connect", DISCORD);
    expect(connected.headers.get("location")).toBe("/settings/chat?notice=connected");
    const page = (await dashboard.get("/settings/chat?notice=connected")).html;
    expect(page).toContain("Connected");
    expect(page).toContain(`bot ...${TOKEN.slice(-4)}`);
    expect(page).toContain(info("answers", "284102345871466496"));
    expect(page).toContain("reads 1 channel when mentioned");
    expect(page).toContain(info("reads", "2234567890123456789"));
    expect(page).toContain(info("status", "1234567890123456789"));
    expect(page).toContain(info("alerts", "1234567890123456789"));
    expect(page).not.toContain(TOKEN);
    expect(page).toContain('action="/settings/chat/discord/test"');
    expect(page).toContain("Send test message");
    expect(page).not.toContain('href="/settings/chat/connect/discord"');
    expect(page).toContain('href="/settings/chat/connect/telegram"');
    expect(page).not.toMatch(ROLE_NAME);

    await dashboard.post("/settings/chat/discord/test");
    // The status channel takes no request, so the test says how to ask.
    expect(sent).toEqual(["Hephaestus is connected. Mention the bot to ask for work."]);
    const alerts = await dashboard.post("/settings/chat/alerts/on");
    expect(alerts.headers.get("location")).toBe("/settings/chat?notice=alerts-on");
    const on = (await dashboard.get("/settings/chat")).html;
    expect(on).toContain('action="/settings/chat/alerts/off"');
    expect(on).toContain("Turn alerts off");
    expect(on).toMatch(/class="st t-done">.*?On<\/span>/);
  });

  it("connects with status and alerts channels and a read list, and shows where each goes", async () => {
    const sent: string[] = [];
    dashboard = await withMessaging(sent);
    await dashboard.post("/settings/chat/discord/connect", {
      ...DISCORD,
      reads: "2234567890123456789, 5234567890123456789",
      status: "3234567890123456789",
      alerts: "4234567890123456789",
    });
    const page = (await dashboard.get("/settings/chat")).html;
    expect(page).toContain(info("reads", "2234567890123456789, 5234567890123456789"));
    expect(page).toContain("reads 2 channels when mentioned");
    expect(page).toContain("status to ...6789 &middot; alerts to ...6789");
    expect(page).toContain(info("status", "3234567890123456789"));
    expect(page).toContain(info("alerts", "4234567890123456789"));
    expect(page).toContain('href="/settings/chat/discord/channels"');
  });

  it("changes a connected bot's channels on a page of its own, and keeps what was typed when refused", async () => {
    dashboard = await withMessaging();
    const unconnected = await fetch(`${dashboard.base}/settings/chat/discord/channels`, {
      headers: { cookie: dashboard.cookie },
      redirect: "manual",
    });
    expect(unconnected.headers.get("location")).toBe("/settings/chat");
    await dashboard.post("/settings/chat/discord/connect", DISCORD);

    const form = await dashboard.get("/settings/chat/discord/channels");
    expect(form.status).toBe(200);
    expect(form.html).toContain('<h1 id="page-title">Discord channels</h1>');
    expect(form.html).toContain('action="/settings/chat/discord/channels"');
    expect(form.html).toContain('name="status" value="1234567890123456789"');
    expect(form.html).toContain("2234567890123456789</textarea>");
    expect(form.html).not.toContain('name="token"');
    expect(form.html).not.toContain('name="channel"');
    expect(form.html).not.toMatch(/request channel/i);
    expect(form.html).not.toContain(TOKEN);
    expect(form.html).not.toMatch(ROLE_NAME);

    const refused = await dashboard.post("/settings/chat/discord/channels", {
      status: "1234567890123456789",
      read_all: "0",
      reads: "general",
    });
    const html = await refused.text();
    expect(refused.status).toBe(400);
    expect(html).toContain("Discord: not changed");
    expect(html).toContain("general is not a Discord channel ID");
    expect(html).toContain("general</textarea>");

    const saved = await dashboard.post("/settings/chat/discord/channels", {
      status: "1234567890123456789",
      read_all: "1",
      reads: "2234567890123456789",
    });
    expect(saved.headers.get("location")).toBe("/settings/chat?notice=channels");
    const page = (await dashboard.get("/settings/chat?notice=channels")).html;
    expect(page).toContain("Channels saved");
    expect(page).toContain("reads every channel it can see when mentioned");
    expect((await dashboard.get("/settings/chat/discord/channels")).html).toContain(
      '<input type="radio" name="read_all" value="1" checked>',
    );

    await dashboard.post("/settings/chat/discord/channels", {
      status: "1234567890123456789",
      read_all: "0",
      reads: "",
    });
    expect((await dashboard.get("/settings/chat")).html).toContain("reads no channel");
  });

  it("connects nothing from a form larger than it reads, and says the form is too large", async () => {
    dashboard = await withMessaging();

    const response = await dashboard.post("/settings/chat/discord/connect", {
      ...DISCORD,
      users: "x".repeat(MAX_FORM_BYTES + 1),
    });

    expect(response.status).toBe(413);
    const html = await response.text();
    expect(html).toContain("The form is too large to read");
    expect(html).not.toMatch(ROLE_NAME);
    expect((await dashboard.get("/settings/chat")).html).toContain(
      'href="/settings/chat/connect/discord"',
    );
  });

  it("asks before it disconnects, from a menu", async () => {
    dashboard = await withMessaging();
    await dashboard.post("/settings/chat/discord/connect", DISCORD);
    const { html } = await dashboard.get("/settings/chat");
    expect(html).toMatch(/<details class="menu"[^>]*>.*?popovertarget="disconnect-discord"/s);
    expect(html).toMatch(
      /id="disconnect-discord" popover role="dialog"[^>]*><form method="post" action="\/settings\/chat\/discord\/disconnect">/,
    );
    expect(html).toContain("Remove the Discord bot's credentials from this host?");

    const response = await dashboard.post("/settings/chat/discord/disconnect");
    expect(response.headers.get("location")).toBe("/settings/chat?notice=disconnected");
    expect((await dashboard.get("/settings/chat")).html).toContain(
      'href="/settings/chat/connect/discord"',
    );
  });

  it("sends a connected platform's connect page back to Chat", async () => {
    dashboard = await withMessaging();
    await dashboard.post("/settings/chat/discord/connect", DISCORD);
    const response = await fetch(`${dashboard.base}/settings/chat/connect/discord`, {
      headers: { cookie: dashboard.cookie },
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings/chat");
  });

  it("says what to fix on the connect page when the token is malformed", async () => {
    dashboard = await withMessaging();
    const response = await dashboard.post("/settings/chat/discord/connect", {
      ...DISCORD,
      token: "oops",
    });
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain("Discord: not changed");
    expect(html).toContain("does not look like a Discord bot token");
    expect(html).toContain('<h1 id="page-title">Connect Discord</h1>');
    expect(html).toContain('action="/settings/chat/discord/connect"');
    expect(html).toContain('name="users" value="284102345871466496"');
    expect(html).not.toContain("oops");
  });

  it("says a deploy comes first when the chat is not set up yet", async () => {
    dashboard = await withMessaging();
    if (root === undefined) throw new Error("no root");
    rmSync(join(root, "profiles"), { recursive: true });
    for (const path of ["/settings/chat", "/settings/chat/connect/discord"]) {
      const { html } = await dashboard.get(path);
      expect(html).toContain("Not ready yet");
      expect(html).toContain('<a href="/settings/versions">Settings</a>');
      expect(html).not.toContain('<form class="form"');
      expect(html).not.toMatch(ROLE_NAME);
    }
  });

  it("says the settings were saved when the restart fails, and retries it", async () => {
    let restarts = 0;
    let fail = true;
    dashboard = await withMessaging([], () => {
      restarts += 1;
      return fail ? Promise.reject(new Error("exit 1")) : Promise.resolve();
    });
    const response = await dashboard.post("/settings/chat/discord/connect", DISCORD);
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain('<h1 id="page-title">Settings</h1>');
    expect(html).toContain("Saved, but not reconnected");
    expect(html).not.toContain("not changed");
    expect(html).toContain('action="/settings/chat/restart"');

    fail = false;
    const retried = await dashboard.post("/settings/chat/restart");
    expect(retried.headers.get("location")).toBe("/settings/chat?notice=restarted");
    expect(restarts).toBe(2);
  });
});

const SLACK_BOT = `xoxb-1234567890-1234567890123-${"a".repeat(24)}`;
const SLACK_APP = `xapp-1-A0123456789-1234567890123-${"b".repeat(64)}`;
const SLACK = {
  token: SLACK_BOT,
  app_token: SLACK_APP,
  users: "U0123ABCDEF",
  channel: "C0123ABCDEF",
};

describe("Chat page, Slack", () => {
  it("connects Slack beside Discord, shows its IDs, sends a test, and never shows either token", async () => {
    const sent: string[] = [];
    dashboard = await withMessaging(sent);
    await dashboard.post("/settings/chat/discord/connect", DISCORD);
    const connected = await dashboard.post("/settings/chat/slack/connect", {
      ...SLACK,
      reads: "C0456GHIJKL",
      alerts: "G0789MNOPQR",
    });
    expect(connected.headers.get("location")).toBe("/settings/chat?notice=connected");
    const page = (await dashboard.get("/settings/chat")).html;
    expect(page).toContain(`bot ...${SLACK_BOT.slice(-4)}`);
    expect(page).toContain(info("answers", "U0123ABCDEF"));
    expect(page).toContain(info("reads", "C0456GHIJKL"));
    expect(page).toContain("answers in ...CDEF without a mention");
    expect(page).toContain(info("no mention", "C0123ABCDEF"));
    expect(page).toContain(info("status", "C0123ABCDEF"));
    expect(page).toContain(info("alerts", "G0789MNOPQR"));
    expect(page).toContain("Discord and Slack");
    expect(page).not.toContain(SLACK_BOT);
    expect(page).not.toContain(SLACK_APP);
    expect(page).toContain('action="/settings/chat/slack/test"');
    expect(page).toContain('href="/settings/chat/slack/channels"');
    expect(page).toContain("Remove the Slack bot's credentials from this host?");
    expect(page).not.toContain('href="/settings/chat/connect/slack"');
    expect(page).not.toMatch(ROLE_NAME);

    await dashboard.post("/settings/chat/slack/test");
    expect(sent).toEqual(["Hephaestus is connected. Ask for work here."]);

    const form = await dashboard.get("/settings/chat/slack/channels");
    expect(form.html).toContain('<h1 id="page-title">Slack channels</h1>');
    expect(form.html).toContain('name="channel" value="C0123ABCDEF"');
    expect(form.html).not.toContain('inputmode="numeric"');
    expect(form.html).not.toContain(SLACK_APP);

    const gone = await dashboard.post("/settings/chat/slack/disconnect");
    expect(gone.headers.get("location")).toBe("/settings/chat?notice=disconnected");
    const after = (await dashboard.get("/settings/chat")).html;
    expect(after).toContain('href="/settings/chat/connect/slack"');
    expect(after).not.toContain('href="/settings/chat/connect/discord"');
  });

  it("connects Slack with no channel that needs no mention, and says where posts go", async () => {
    const sent: string[] = [];
    dashboard = await withMessaging(sent);
    const connected = await dashboard.post("/settings/chat/slack/connect", {
      ...SLACK,
      channel: "",
      read_all: "0",
      reads: "C0456GHIJKL",
      status: "C0123ABCDEF",
    });
    expect(connected.headers.get("location")).toBe("/settings/chat?notice=connected");
    const page = (await dashboard.get("/settings/chat")).html;
    expect(page).toContain("reads 1 channel when mentioned &middot; status and alerts to ...CDEF");
    expect(page).not.toContain("without a mention");
    expect(page).toContain(info("status", "C0123ABCDEF"));
    expect(page).toContain(info("alerts", "C0123ABCDEF"));

    await dashboard.post("/settings/chat/slack/test");
    expect(sent).toEqual(["Hephaestus is connected. Mention the bot to ask for work."]);

    const form = (await dashboard.get("/settings/chat/slack/channels")).html;
    expect(form).not.toMatch(/request channel/i);
    expect(form).toContain('name="channel" value=""');
    expect(form).toContain("C0456GHIJKL</textarea>");

    const saved = await dashboard.post("/settings/chat/slack/channels", {
      channel: "",
      read_all: "1",
      reads: "",
      status: "C0123ABCDEF",
      alerts: "G0789MNOPQR",
    });
    expect(saved.headers.get("location")).toBe("/settings/chat?notice=channels");
    const after = (await dashboard.get("/settings/chat")).html;
    expect(after).toContain("reads every channel it can see when mentioned");
    expect(after).toContain(info("alerts", "G0789MNOPQR"));

    const refused = await dashboard.post("/settings/chat/slack/channels", {
      channel: "",
      read_all: "0",
      reads: "C0456GHIJKL",
      status: "",
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(
      "Give the ID of the Slack channel for status posts and alerts.",
    );
  });

  it("says what to fix when the app token is missing, and keeps neither token", async () => {
    dashboard = await withMessaging();
    const response = await dashboard.post("/settings/chat/slack/connect", {
      ...SLACK,
      app_token: "",
    });
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain("Slack: not changed");
    expect(html).toContain("does not look like a Slack app-level token");
    expect(html).toContain('name="users" value="U0123ABCDEF"');
    expect(html).not.toContain(SLACK_BOT);
  });
});

/** The Chat tab's row for one platform. */
function platformRowOf(html: string, label: string): string {
  return (
    new RegExp(
      `<li class="row"><div class="main"><span class="title">${label}</span>.*?</li>`,
      "s",
    ).exec(html)?.[0] ?? ""
  );
}

describe("Chat tab layout", () => {
  it("opens with the platforms, with no note on when a change applies", async () => {
    dashboard = await withMessaging();
    const { html } = await dashboard.get("/settings/chat");
    expect(html).toContain('<section class="sec"><div class="sec-head"><h2>Platforms');
    expect(html).not.toContain("Applies at once");
    expect(platformRowOf(html, "Telegram")).toContain('<span class="subline">not connected</span>');
  });

  it("shortens a connected bot's line and keeps the full IDs in its menu", async () => {
    dashboard = await withMessaging();
    await dashboard.post("/settings/chat/discord/connect", DISCORD);
    const row = platformRowOf((await dashboard.get("/settings/chat")).html, "Discord");
    expect(row).toContain(
      `<span class="subline">bot ...${TOKEN.slice(-4)} &middot; answers 1 user &middot; reads 1 channel when mentioned &middot; status and alerts to ...6789</span>`,
    );
    const pop = row.slice(row.indexOf('<div class="pop">'));
    expect(pop).toContain(
      '<span class="menu-info"><span class="k">answers</span> 284102345871466496</span>',
    );
    expect(pop).toContain(
      '<span class="menu-info"><span class="k">reads</span> 2234567890123456789</span>',
    );
    expect(pop).toContain(
      '<span class="menu-info"><span class="k">status</span> 1234567890123456789</span>',
    );
    expect(pop).toContain(
      '<span class="menu-info"><span class="k">alerts</span> 1234567890123456789</span>',
    );
    expect(pop.indexOf("menu-info")).toBeLessThan(pop.indexOf("Change channels"));
  });

  it("names status and alerts apart when they go to different places, and a direct chat in words", async () => {
    dashboard = await withMessaging();
    await dashboard.post("/settings/chat/telegram/connect", {
      token: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi",
      users: "111222333",
      alerts: "-100444555666",
    });
    const row = platformRowOf((await dashboard.get("/settings/chat")).html, "Telegram");
    expect(row).toContain(
      "answers 1 user &middot; reads your direct chat &middot; status to your direct chat &middot; alerts to ...5666</span>",
    );
  });

  it("says where alerts go and what they are", async () => {
    dashboard = await withMessaging();
    await dashboard.post("/settings/chat/discord/connect", DISCORD);
    const html = (await dashboard.get("/settings/chat")).html;
    expect(html).toContain(
      '<span class="title">Post what needs you to the alerts channel on Discord</span><span class="subline">Escalations, reverts, proposals, worker sign-ins, and resource alerts.</span>',
    );
  });

  it("folds Telegram's four optional chat fields under one line", async () => {
    dashboard = await withMessaging();
    const { html } = await dashboard.get("/settings/chat/connect/telegram");
    const folded =
      /<details class="fold"><summary>Chats \(optional\): request, read, status, alerts<\/summary>.*?<\/details>/s.exec(
        html,
      )?.[0];
    expect(folded).toBeDefined();
    for (const name of ["channel", "reads", "read_all", "status", "alerts"]) {
      expect(folded).toContain(`name="${name}"`);
    }
    expect(html.slice(0, html.indexOf('<details class="fold">'))).toContain('name="users"');
  });

  it("opens Telegram's chat fold when a refused form had something in it", async () => {
    dashboard = await withMessaging();
    const refused = await dashboard.post("/settings/chat/telegram/connect", {
      token: "bad",
      users: "111222333",
      status: "-100444555666",
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('<details class="fold" open><summary>Chats (optional)');
  });
});
