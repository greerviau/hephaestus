import {
  MessagingError,
  PLATFORM_NAMES,
  PLATFORMS,
  RestartError,
  statusTarget,
  type ChannelInput,
  type PlatformName,
  type PlatformState,
} from "../messaging.js";
import type { FactoryPages } from "./factory.js";
import { AT_ONCE, configTab } from "./config-page.js";
import {
  buttonLink,
  callout,
  checkbox,
  dialog,
  empty,
  escapeHtml,
  externalLink,
  input,
  lookup,
  fold,
  menu,
  postButton,
  rowList,
  section,
  statusText,
  textarea,
  type MenuItem,
  type Row,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";

/** The platform names as a regex group, so each route takes every platform. */
const NAMES = `(${PLATFORM_NAMES.join("|")})`;

/** How to make a bot on each platform, shown beside its form. Safe HTML. */
const STEPS: Record<PlatformName, string[]> = {
  discord: [
    `On ${externalLink("https://discord.com/developers/applications", "the Discord developer portal")}, create an application, open Bot, and reset and copy the token. Turn on Message Content Intent.`,
    "Under OAuth2, URL Generator, tick bot, and the permissions View Channels, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History, and Attach Files. Open the URL to invite the bot to your server.",
    "In Discord, turn on Developer Mode, then right-click your name for your user ID and each channel you will use for its ID.",
  ],
  telegram: [
    "In Telegram, message @BotFather, send /newbot, and copy the token it gives you.",
    "Message @userinfobot to get your numeric user ID.",
    "Leave the chat empty to use your direct chat with the bot, or give a group's ID.",
  ],
  slack: [
    `On ${externalLink("https://api.slack.com/apps", "Slack's app page")}, create an app from scratch. Under Socket Mode, turn it on and make an app-level token with the connections:write scope. Under Event Subscriptions, subscribe the bot to message.channels, message.groups, message.im, and app_mention.`,
    "Under OAuth &amp; Permissions, add the bot scopes chat:write, channels:history, groups:history, im:history, app_mentions:read, users:read, channels:read, groups:read, files:read, files:write, and reactions:write, install the app to your workspace, and copy the Bot User OAuth Token. Invite the bot to your channels.",
    "In Slack, open your profile and choose Copy member ID for your user ID. Open a channel's details for its channel ID at the bottom.",
  ],
};

const NOTICES: Record<string, { title: string; text: string }> = {
  connected: {
    title: "Connected",
    text: "Hephaestus restarted its messaging gateway with the bot. Send a test message to check it.",
  },
  disconnected: { title: "Disconnected", text: "The bot's credentials were removed." },
  restarted: {
    title: "Reconnected",
    text: "The messaging gateway restarted with the saved settings.",
  },
  tested: { title: "Test message sent", text: "Check the status channel for it." },
  channels: {
    title: "Channels saved",
    text: "Hephaestus restarted its messaging gateway with the new channels.",
  },
  "alerts-on": {
    title: "Alerts on",
    text: "Each new item that needs you is posted to the chat, starting from now.",
  },
  "alerts-off": { title: "Alerts off", text: "Nothing more is posted to the chat." },
};

const SEP = " &middot; ";

/** What went wrong with an action, for the page the owner lands on. */
interface Problem {
  label?: string;
  text: string;
  /** The settings were saved and only the gateway restart failed. */
  restart: boolean;
}

/** What the owner typed on a connect form that the server refused, without the token. */
interface Typed {
  users: string;
  channel: string;
  reads: string;
  readAll: boolean;
  status: string;
  alerts: string;
}

function typedFrom(form: URLSearchParams): Typed {
  return {
    users: form.get("users") ?? "",
    channel: form.get("channel") ?? "",
    reads: form.get("reads") ?? "",
    readAll: form.get("read_all") === "1",
    status: form.get("status") ?? "",
    alerts: form.get("alerts") ?? "",
  };
}

function channelInput(typed: Typed): ChannelInput {
  return {
    home: typed.channel,
    reads: typed.reads,
    readAll: typed.readAll,
    status: typed.status,
    alerts: typed.alerts,
  };
}

/** What a connected platform has saved, in the form's terms. */
function typedOf(state: PlatformState): Typed {
  return {
    users: state.users.join(", "),
    channel: state.request ?? "",
    reads: state.reads.join(", "),
    readAll: state.readAll,
    status: state.status ?? "",
    alerts: state.alerts ?? "",
  };
}

/** The Chat pages: connect Hephaestus to a chat, where you ask for work and get its alerts. */
export function messagingRoutes(factory: FactoryPages): Route[] {
  const messaging = factory.messaging;
  return [
    {
      method: "GET",
      path: /^\/settings\/chat$/,
      handle: (context) => {
        page(context, 200, context.url.searchParams.get("notice") ?? "", undefined);
      },
    },
    {
      method: "GET",
      path: new RegExp(`^/settings/chat/connect/${NAMES}$`),
      handle: (context) => {
        const { response, params } = context;
        const platform = params[0] as PlatformName;
        // A connected platform has no form to show: connecting again would replace its bot unasked.
        if (messaging?.ready() === true && stateOf(platform)?.connected === true) {
          redirect(response, "/settings/chat");
          return;
        }
        connectPage(context, 200, platform, undefined, undefined);
      },
    },
    {
      method: "POST",
      path: new RegExp(`^/settings/chat/${NAMES}/(connect|disconnect|test)$`),
      handle: (context) => act(context),
    },
    {
      method: "GET",
      path: new RegExp(`^/settings/chat/${NAMES}/channels$`),
      handle: (context) => {
        const { response, params } = context;
        const platform = params[0] as PlatformName;
        const state = stateOf(platform);
        // Only a connected bot has channels to change; connecting sets them first.
        if (messaging?.ready() === true && state?.connected !== true) {
          redirect(response, "/settings/chat");
          return;
        }
        channelsPage(
          context,
          200,
          platform,
          undefined,
          state === undefined ? undefined : typedOf(state),
        );
      },
    },
    {
      method: "POST",
      path: new RegExp(`^/settings/chat/${NAMES}/channels$`),
      handle: async (context) => {
        const { response, params } = context;
        const platform = params[0] as PlatformName;
        const form = await context.form();
        if (form === undefined) return;
        if (messaging === undefined) {
          redirect(response, "/settings/chat");
          return;
        }
        const typed = typedFrom(form);
        try {
          await messaging.setChannels(platform, channelInput(typed));
          redirect(response, "/settings/chat?notice=channels");
        } catch (error) {
          const problem = {
            label: PLATFORMS[platform].label,
            text: messageOf(error),
            restart: error instanceof RestartError,
          };
          if (problem.restart) page(context, 400, "", problem);
          else channelsPage(context, 400, platform, problem, typed);
        }
      },
    },
    {
      method: "POST",
      path: /^\/settings\/chat\/restart$/,
      handle: async (context) => {
        const { response } = context;
        if (messaging === undefined) {
          redirect(response, "/settings/chat");
          return;
        }
        try {
          await messaging.restart();
          redirect(response, "/settings/chat?notice=restarted");
        } catch (error) {
          page(context, 400, "", { text: messageOf(error), restart: true });
        }
      },
    },
    {
      method: "POST",
      path: /^\/settings\/chat\/alerts\/(on|off)$/,
      handle: ({ response, params }) => {
        if (messaging === undefined) {
          redirect(response, "/settings/chat");
          return;
        }
        const on = params[0] === "on";
        messaging.setAlerts(on);
        redirect(response, `/settings/chat?notice=alerts-${on ? "on" : "off"}`);
      },
    },
  ];

  function stateOf(platform: PlatformName): PlatformState | undefined {
    return messaging?.states().find((state) => state.platform === platform);
  }

  async function act(context: RouteContext): Promise<void> {
    const { response, params } = context;
    const platform = params[0] as PlatformName;
    const action = params[1];
    const form = await context.form();
    if (form === undefined) return;
    if (messaging === undefined) {
      redirect(response, "/settings/chat");
      return;
    }
    const typed = typedFrom(form);
    try {
      if (action === "connect") {
        await messaging.connect(platform, {
          token: form.get("token") ?? "",
          appToken: form.get("app_token") ?? "",
          users: typed.users,
          ...channelInput(typed),
        });
        redirect(response, "/settings/chat?notice=connected");
      } else if (action === "disconnect") {
        await messaging.disconnect(platform);
        redirect(response, "/settings/chat?notice=disconnected");
      } else {
        const state = stateOf(platform);
        // Only a request channel or chat takes a request without a mention.
        const free =
          PLATFORMS[platform].request === "direct" ||
          (state?.request !== undefined && statusTarget(state) === state.request);
        await messaging.send(
          platform,
          free
            ? "Hephaestus is connected. Ask for work here."
            : "Hephaestus is connected. Mention the bot to ask for work.",
        );
        redirect(response, "/settings/chat?notice=tested");
      }
    } catch (error) {
      const problem = {
        label: PLATFORMS[platform].label,
        text: messageOf(error),
        restart: error instanceof RestartError,
      };
      // A refused connect leaves the platform unconnected, so the owner goes back to the form; a
      // failed restart saved the settings, and the retry button is on the Chat page.
      if (action === "connect" && !problem.restart) {
        connectPage(context, 400, platform, problem, typed);
      } else page(context, 400, "", problem);
    }
  }

  /** The page when the chat cannot be set up yet, or undefined when it can. */
  function unavailable(): string | undefined {
    if (messaging === undefined) {
      return empty("Chat needs the factory's Hermes, which this install does not have.");
    }
    if (!messaging.ready()) {
      return callout(
        "info",
        "Not ready yet",
        'Deploy a config version on <a href="/settings/versions">Settings</a> first. It sets up the chat.',
      );
    }
    return undefined;
  }

  function page(
    context: RouteContext,
    status: number,
    notice: string,
    problem: Problem | undefined,
  ): void {
    const tab = (body: string): void => {
      configTab(factory, context, "chat", body, status);
    };
    const blocked = unavailable();
    if (messaging === undefined || blocked !== undefined) {
      tab(blocked ?? "");
      return;
    }
    const shown = lookup(NOTICES, notice);
    const live = context.store.read("the chat connections", () => ({
      states: messaging.states(),
      alerts: messaging.alertsOn(),
    }));
    if (!live.ok) {
      tab(context.store.banner);
      return;
    }
    const { states, alerts } = live.value;
    const connected = states.filter((state) => state.connected);
    const alertsBody =
      connected.length === 0
        ? empty("Connect a platform first.")
        : rowList([
            {
              title: `Post what needs you to the alerts ${alertsNoun(connected)} on ${listed(connected.map((state) => state.label))}`,
              sub: "Escalations, reverts, proposals, worker sign-ins, and resource alerts.",
              aside: `${statusText(alerts ? "done" : "off", alerts ? "On" : "Off")}${postButton(
                `/settings/chat/alerts/${alerts ? "off" : "on"}`,
                alerts ? "Turn alerts off" : "Turn alerts on",
              )}`,
            },
          ]);
    const body = `${shown === undefined ? "" : callout("info", shown.title, escapeHtml(shown.text))}${
      problem === undefined
        ? ""
        : callout(
            "err",
            problem.restart
              ? "Saved, but not reconnected"
              : `${problem.label ?? "Chat"}: not changed`,
            escapeHtml(problem.text),
            problem.restart
              ? postButton("/settings/chat/restart", "Restart the gateway", { variant: "primary" })
              : undefined,
          )
    }<p class="tab-note">${AT_ONCE}</p>${section({ title: "Platforms", body: rowList(states.map(platformRow)) })}${section(
      {
        title: "Alerts",
        body: alertsBody,
      },
    )}${connected.map(disconnectDialog).join("")}`;
    tab(body);
  }

  function connectPage(
    context: RouteContext,
    status: number,
    name: PlatformName,
    problem: Problem | undefined,
    typed: Typed | undefined,
  ): void {
    const platform = PLATFORMS[name];
    const title = `Connect ${platform.label}`;
    const error =
      problem === undefined
        ? ""
        : callout("err", `${platform.label}: not changed`, escapeHtml(problem.text));
    const form = `<form class="form" method="post" action="/settings/chat/${name}/connect" autocomplete="off">
${input("token", "Bot token", { type: "password", autocomplete: "off", hint: "Stored on this host and never shown again." })}
${platform.appToken === undefined ? "" : `${input("app_token", "App-level token", { type: "password", autocomplete: "off", hint: "The xapp- token for Socket Mode." })}\n`}${input("users", "Your user ID", { value: typed?.users, inputmode: numeric(name), hint: "Only these users can use the bot. Comma-separated." })}
${platform.request === "direct" ? foldedChats(name, typed) : channelFields(name, typed)}
<div class="savebar"><button type="submit" class="primary">${escapeHtml(title)}</button><a href="/settings/chat">Cancel</a></div>
</form>`;
    const steps = section({
      title: "Where to find these",
      body: `<ol class="steps">${STEPS[name].map((step) => `<li>${step}</li>`).join("")}</ol>`,
    });
    context.render(title, unavailable() ?? `${error}<div class="cols">${form}${steps}</div>`, {
      status,
      section: "/settings",
      crumbs: [["Settings", "/settings"], ["Chat", "/settings/chat"], [title]],
    });
  }

  /** The page that changes a connected bot's channels, without its token. */
  function channelsPage(
    context: RouteContext,
    status: number,
    name: PlatformName,
    problem: Problem | undefined,
    typed: Typed | undefined,
  ): void {
    const platform = PLATFORMS[name];
    const title = `${platform.label} channels`;
    const error =
      problem === undefined
        ? ""
        : callout("err", `${platform.label}: not changed`, escapeHtml(problem.text));
    const form = `<form class="form" method="post" action="/settings/chat/${name}/channels" autocomplete="off">
${channelFields(name, typed)}
<div class="savebar"><button type="submit" class="primary">Save channels</button><a href="/settings/chat">Cancel</a></div>
</form>`;
    context.render(title, unavailable() ?? `${error}${form}`, {
      status,
      section: "/settings",
      crumbs: [["Settings", "/settings"], ["Chat", "/settings/chat"], [title]],
    });
  }
}

/**
 * Telegram's chat fields on its connect form, which are all optional: folded under one line,
 * and open when a refused form comes back with something in them.
 */
function foldedChats(name: PlatformName, typed: Typed | undefined): string {
  const filled =
    typed !== undefined &&
    (typed.readAll ||
      [typed.channel, typed.reads, typed.status, typed.alerts].some((v) => v !== ""));
  return fold(
    "Chats (optional): request, read, status, alerts",
    channelFields(name, typed),
    filled,
  );
}

/** The channel fields that the connect and channels forms share. */
function channelFields(name: PlatformName, typed: Typed | undefined): string {
  if (PLATFORMS[name].request !== "direct") return mentionFields(name, typed);
  const inputmode = numeric(name);
  return [
    input("channel", "Request chat ID (optional)", {
      value: typed?.channel,
      inputmode,
      required: false,
      hint: "Empty uses your direct chat with the bot.",
    }),
    textarea("reads", "Other chats the bot reads (optional)", {
      value: typed?.reads,
      rows: 2,
      required: false,
      hint: "Group chat IDs, comma-separated.",
    }),
    checkbox("read_all", "Let the bot read every chat it can see", {
      checked: typed?.readAll === true,
    }),
    input("status", "Status chat ID (optional)", {
      value: typed?.status,
      inputmode,
      required: false,
      hint: "Job results and restarts. Empty uses the request chat.",
    }),
    input("alerts", "Alerts chat ID (optional)", {
      value: typed?.alerts,
      inputmode,
      required: false,
      hint: "Anything that needs you. Empty uses the status chat.",
    }),
  ].join("\n");
}

/**
 * The channel fields of a platform where the bot answers when mentioned: one
 * choice of where it reads, Slack's optional channel that needs no mention,
 * and where Hephaestus posts. The list hides while every channel is chosen.
 */
function mentionFields(name: PlatformName, typed: Typed | undefined): string {
  const inputmode = numeric(name);
  const all = typed?.readAll === true;
  const free = PLATFORMS[name].request === "optional";
  const choice = (value: string, checked: boolean, title: string): string =>
    `<label class="choice"><input type="radio" name="read_all" value="${value}"${checked ? " checked" : ""}><strong>${escapeHtml(title)}</strong></label>`;
  const access = `<fieldset class="access"><legend>Channels the bot reads</legend><div class="choices two">${choice(
    "0",
    !all,
    "Only the channels I list",
  )}${choice("1", all, "Every channel it is in")}</div>
<div class="access-list">${textarea("reads", "Channel IDs", {
    value: typed?.reads,
    rows: 2,
    required: false,
    hint: "Comma-separated.",
  })}</div>
<p class="hint">The bot answers only when mentioned, in its own thread.</p></fieldset>`;
  return [
    access,
    ...(free
      ? [
          input("channel", "No-mention channel ID (optional)", {
            value: typed?.channel,
            inputmode,
            required: false,
            hint: "The bot also reads this channel and answers every message there, in its own thread.",
          }),
        ]
      : []),
    input("status", "Status channel ID", {
      value: typed?.status,
      inputmode,
      required: !free,
      hint: free
        ? "Job results, restarts, and test messages. Empty uses the no-mention channel."
        : "Job results, restarts, and test messages.",
    }),
    input("alerts", "Alerts channel ID (optional)", {
      value: typed?.alerts,
      inputmode,
      required: false,
      hint: "Anything that needs you. Empty uses the status channel.",
    }),
  ].join("\n");
}

/** What the platform calls the place a bot reads: a channel, or a chat on Telegram. */
function noun(name: PlatformName): string {
  return PLATFORMS[name].noun;
}

/** The number pad for platforms whose IDs are numbers. */
function numeric(name: PlatformName): "numeric" | undefined {
  return PLATFORMS[name].numericIds ? "numeric" : undefined;
}

/** What the alerts go to on the connected platforms: a channel, a chat on Telegram, or both. */
function alertsNoun(connected: readonly PlatformState[]): string {
  const telegram = connected.filter((state) => state.platform === "telegram").length;
  if (telegram === 0) return "channel";
  return telegram === connected.length ? "chat" : "chat or channel";
}

/** Names as a sentence lists them: "A", "A and B", or "A, B, and C". */
function listed(names: string[]): string {
  return names.length < 3
    ? names.join(" and ")
    : `${names.slice(0, -1).join(", ")}, and ${names.at(-1) ?? ""}`;
}

function disconnectId(state: PlatformState): string {
  return `disconnect-${state.platform}`;
}

/** An ID shortened to its last four characters, as the row shows it; the menu has it whole. */
function shortId(id: string): string {
  return id.length <= 4 ? escapeHtml(id) : `...${escapeHtml(id.slice(-4))}`;
}

/** Where a post goes, in the row's short form. */
function postTarget(state: PlatformState, id: string | undefined): string {
  if (id === undefined) return "nowhere";
  // A Telegram chat with the first allowed user is that user's direct chat.
  if (state.platform === "telegram" && id === state.users[0]) return "your direct chat";
  return shortId(id);
}

/** What a connected bot reads, in the row's short form. */
function readsLine(state: PlatformState): string {
  const where = noun(state.platform);
  if (PLATFORMS[state.platform].request === "direct") {
    if (state.readAll) return `reads every ${where} it can see`;
    const first =
      state.request === undefined ? "your direct chat" : `${where} ${shortId(state.request)}`;
    return state.reads.length === 0
      ? `reads ${first}`
      : `reads ${first} and ${count(state.reads.length, `other ${where}`)}`;
  }
  const mentioned = state.readAll
    ? `reads every ${where} it can see when mentioned`
    : state.reads.length === 0
      ? state.request === undefined
        ? `reads no ${where}`
        : undefined
      : `reads ${count(state.reads.length, where)} when mentioned`;
  return [
    mentioned,
    state.request === undefined
      ? undefined
      : `answers in ${shortId(state.request)} without a mention`,
  ]
    .filter((part) => part !== undefined)
    .join(SEP);
}

function count(n: number, one: string): string {
  return `${String(n)} ${one}${n === 1 ? "" : "s"}`;
}

function platformRow(state: PlatformState): Row {
  if (!state.connected) {
    return {
      title: state.label,
      sub: "not connected",
      aside: buttonLink(`/settings/chat/connect/${state.platform}`, "Connect"),
    };
  }
  const status = statusTarget(state);
  const posts =
    status === state.home
      ? [`status and alerts to ${postTarget(state, status)}`]
      : [`status to ${postTarget(state, status)}`, `alerts to ${postTarget(state, state.home)}`];
  const ids: MenuItem[] = [
    { label: "answers", info: state.users.join(", ") },
    ...(state.request === undefined
      ? []
      : [
          {
            label: PLATFORMS[state.platform].request === "direct" ? "requests" : "no mention",
            info: state.request,
          },
        ]),
    ...(state.reads.length === 0 ? [] : [{ label: "reads", info: state.reads.join(", ") }]),
    ...(status === undefined ? [] : [{ label: "status", info: status }]),
    ...(state.home === undefined ? [] : [{ label: "alerts", info: state.home }]),
  ];
  return {
    title: state.label,
    sub: [
      `bot ...${escapeHtml(state.tokenEnd ?? "")}`,
      `answers ${count(state.users.length, "user")}`,
      readsLine(state),
      ...posts,
    ].join(SEP),
    aside: `${statusText("done", "Connected")}${postButton(`/settings/chat/${state.platform}/test`, "Send test message")}${menu(
      [
        ...ids,
        { label: "Change channels", href: `/settings/chat/${state.platform}/channels` },
        { label: "Disconnect", dialog: disconnectId(state), danger: true },
      ],
      `More actions for ${state.label}`,
    )}`,
  };
}

/** The confirm that Disconnect opens. It sits outside the menu, which hides its content when closed. */
function disconnectDialog(state: PlatformState): string {
  return dialog({
    id: disconnectId(state),
    title: `Disconnect ${state.label}`,
    body: `<p>Remove the ${escapeHtml(state.label)} bot's credentials from this host?</p><p class="muted">Requests and alerts stop there until you connect again.</p>`,
    action: `/settings/chat/${state.platform}/disconnect`,
    submit: "Disconnect",
    danger: true,
  });
}

/** What to tell the owner: a refusal says what to fix; anything else is logged, since it may carry details. */
function messageOf(error: unknown): string {
  if (error instanceof MessagingError) return error.message;
  console.error("A messaging action failed", error);
  return "Hephaestus could not change the connection. The service log has the error.";
}
