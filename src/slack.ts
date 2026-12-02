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
export interface SlackHistoryPage {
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
    const response = await this.fetcher(`${API}/${method}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${this.token}`, "User-Agent": "Hephaestus (factory bot)" },
    });
    if (!response.ok) {
      throw new SlackError(`Slack answered ${String(response.status)} for ${method}`);
    }
    // Slack answers 200 for most failures and says why in the body.
    const body = (await response.json()) as { ok?: boolean; error?: string; needed?: string } & T;
    if (body.ok !== true) {
      throw new SlackError(
        `Slack refused ${method}: ${body.error ?? "no reason given"}`,
        body.error,
        body.needed,
      );
    }
    return body;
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

  /** A channel's newest top-level messages, newest first. */
  async history(channel: string, limit = 100): Promise<SlackMessage[]> {
    return (
      await this.get<{ messages: SlackMessage[] }>("conversations.history", {
        channel,
        limit: String(limit),
      })
    ).messages;
  }

  /** One page of a channel's top-level messages, newest first, from `cursor` when it is given. */
  async historyPage(channel: string, cursor?: string, limit = 200): Promise<SlackHistoryPage> {
    const body = await this.get<{
      messages: SlackMessage[];
      response_metadata?: { next_cursor?: string };
    }>("conversations.history", { channel, cursor, limit: String(limit) });
    const next = body.response_metadata?.next_cursor;
    return { messages: body.messages, ...(next === undefined || next === "" ? {} : { next }) };
  }

  /** One page of a thread's messages, oldest first, from `cursor` when it is given. */
  async repliesPage(
    channel: string,
    ts: string,
    cursor?: string,
    limit = 200,
  ): Promise<SlackHistoryPage> {
    const body = await this.get<{
      messages: SlackMessage[];
      response_metadata?: { next_cursor?: string };
    }>("conversations.replies", { channel, ts, cursor, limit: String(limit) });
    const next = body.response_metadata?.next_cursor;
    return { messages: body.messages, ...(next === undefined || next === "" ? {} : { next }) };
  }

  /** A thread's messages, oldest first, or only those after `oldest` when it is given. */
  async replies(
    channel: string,
    ts: string,
    oldest?: string,
    limit = 200,
  ): Promise<SlackMessage[]> {
    return (
      await this.get<{ messages: SlackMessage[] }>("conversations.replies", {
        channel,
        ts,
        oldest,
        limit: String(limit),
      })
    ).messages;
  }
}

/** A Slack timestamp as a number that keeps its order; Slack writes six digits after the point. */
export function tsOrder(ts: string): bigint {
  const [seconds = "0", micros = ""] = ts.split(".");
  return BigInt(seconds) * 1_000_000n + BigInt(micros.padEnd(6, "0").slice(0, 6) || "0");
}
