import type { Fetch } from "./discord.js";

/** The few Slack Web API reads Hephaestus needs to find a request's thread. */
export interface SlackMessage {
  ts: string;
  text?: string;
  user?: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
}

const API = "https://slack.com/api";

export class SlackError extends Error {
  constructor(
    message: string,
    /** Slack's error code, such as `missing_scope`. */
    readonly code?: string,
    /** The scope Slack says a `missing_scope` call needs. */
    readonly needed?: string,
  ) {
    super(message);
  }
}

/** One page of a channel's or thread's messages, and the cursor of the next page when there is one. */
interface SlackHistoryPage {
  messages: SlackMessage[];
  next?: string;
}

/** Reads from Slack as the factory's bot. The token goes only into the request header. */
export class SlackApi {
  constructor(
    private readonly token: string,
    private readonly fetcher: Fetch = (url, init) => fetch(url, init),
  ) {}

  private async get<T>(method: string, query: Record<string, string | undefined>): Promise<T> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, value);
    }
    return this.call<T>(method, `${API}/${method}?${params.toString()}`, {});
  }

  /** A write, which Slack takes as a form in the body. */
  private async post(method: string, form: Record<string, string>): Promise<void> {
    await this.call(method, `${API}/${method}`, {
      method: "POST",
      body: new URLSearchParams(form).toString(),
      contentType: "application/x-www-form-urlencoded",
    });
  }

  private async call<T>(
    method: string,
    url: string,
    request: { method?: "POST"; body?: string; contentType?: string },
  ): Promise<T> {
    const response = await this.fetcher(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "User-Agent": "Hephaestus (factory bot)",
        ...(request.contentType === undefined ? {} : { "Content-Type": request.contentType }),
      },
      ...(request.method === undefined ? {} : { method: request.method, body: request.body }),
    });
    if (!response.ok) {
      throw new SlackError(`Slack answered ${String(response.status)} for ${method}`);
    }
    // Slack answers 200 for most failures and says why in the body.
    const body = (await response.json()) as { ok?: boolean; error?: string; needed?: string } & T;
    if (body.ok !== true) {
      const needed = body.needed === undefined ? "" : ` (needs ${body.needed})`;
      throw new SlackError(
        `Slack refused ${method}: ${body.error ?? "no reason given"}${needed}`,
        body.error,
        body.needed,
      );
    }
    return body;
  }

  /** Puts an emoji on a message; one the bot already put there counts as added. Needs reactions:write. */
  async react(channel: string, ts: string, name: string): Promise<void> {
    await this.post("reactions.add", { channel, timestamp: ts, name }).catch(
      allow("already_reacted"),
    );
  }

  /** Takes the bot's emoji off a message; one already gone counts as removed. Needs reactions:write. */
  async unreact(channel: string, ts: string, name: string): Promise<void> {
    await this.post("reactions.remove", { channel, timestamp: ts, name }).catch(
      allow("no_reaction"),
    );
  }

  /** The bot's own member ID, which its messages carry as their user. */
  async botId(): Promise<string> {
    return (await this.get<{ user_id: string }>("auth.test", {})).user_id;
  }

  /**
   * The public and private channels the bot is in, at most `pages` pages of 200. Needs the
   * channels:read and groups:read scopes.
   */
  async memberChannels(pages = 5): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < pages; page += 1) {
      const body = await this.get<{
        channels: { id: string }[];
        response_metadata?: { next_cursor?: string };
      }>("users.conversations", {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: "200",
        cursor,
      });
      ids.push(...body.channels.map((channel) => channel.id));
      cursor = body.response_metadata?.next_cursor;
      if (cursor === undefined || cursor === "") break;
    }
    return ids;
  }

  /** One page of a channel's top-level messages, newest first, from `cursor` when it is given. */
  async history(
    channel: string,
    page: { cursor?: string | undefined; limit?: number } = {},
  ): Promise<SlackHistoryPage> {
    return this.page("conversations.history", {
      channel,
      cursor: page.cursor,
      limit: String(page.limit ?? 200),
    });
  }

  /**
   * One page of a thread's messages, oldest first, from `cursor` when it is given, and only
   * those after `oldest` when it is given.
   */
  async replies(
    channel: string,
    ts: string,
    page: { cursor?: string | undefined; oldest?: string | undefined; limit?: number } = {},
  ): Promise<SlackHistoryPage> {
    return this.page("conversations.replies", {
      channel,
      ts,
      cursor: page.cursor,
      oldest: page.oldest,
      limit: String(page.limit ?? 200),
    });
  }

  private async page(
    method: string,
    query: Record<string, string | undefined>,
  ): Promise<SlackHistoryPage> {
    const body = await this.get<{
      messages: SlackMessage[];
      response_metadata?: { next_cursor?: string };
    }>(method, query);
    const next = body.response_metadata?.next_cursor;
    return { messages: body.messages, ...(next === undefined || next === "" ? {} : { next }) };
  }
}

/** A catch handler that lets Slack's `code` pass as success and throws any other failure. */
function allow(code: string): (error: unknown) => void {
  return (error) => {
    if (!(error instanceof SlackError) || error.code !== code) throw error;
  };
}

/** A Slack timestamp as a number that keeps its order; Slack writes six digits after the point. */
export function tsOrder(ts: string): bigint {
  const [seconds = "0", micros = ""] = ts.split(".");
  return BigInt(seconds) * 1_000_000n + BigInt(micros.padEnd(6, "0").slice(0, 6) || "0");
}

/** A Slack timestamp as milliseconds since the epoch, keeping the microseconds that order it. */
export function tsMillis(ts: string): number {
  return Number(tsOrder(ts)) / 1000;
}
