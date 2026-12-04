/** The few Discord REST reads Hephaestus needs to find a request's thread. */
export interface DiscordMessage {
  id: string;
  content: string;
  author: { id: string; bot?: boolean; username?: string; global_name?: string | null };
  timestamp?: string;
}

export interface DiscordThread {
  id: string;
  parent_id: string | null;
}

export interface DiscordChannel {
  id: string;
  type: number;
  guild_id?: string;
  parent_id?: string | null;
}

export type Fetch = (
  url: string,
  init: { headers: Record<string, string>; method?: "POST"; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

const API = "https://discord.com/api/v10";

export class DiscordError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** Discord's JSON error code, such as 50001 for Missing Access. */
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Reads from Discord as the factory's bot. The token goes only into the request header. */
export class DiscordApi {
  constructor(
    private readonly token: string,
    private readonly fetcher: Fetch = (url, init) => fetch(url, init),
  ) {}

  private async get<T>(path: string): Promise<T> {
    const response = await this.fetcher(`${API}${path}`, {
      headers: { Authorization: `Bot ${this.token}`, "User-Agent": "Hephaestus (factory bot)" },
    });
    if (!response.ok) {
      const body = (await Promise.resolve()
        .then(() => response.json())
        .catch(() => undefined)) as { code?: unknown } | undefined;
      throw new DiscordError(
        `Discord answered ${String(response.status)} for ${path}`,
        response.status,
        typeof body?.code === "number" ? body.code : undefined,
      );
    }
    return (await response.json()) as T;
  }

  /** The bot's own application flags, which say which privileged intents it may use. */
  async applicationFlags(): Promise<number> {
    return (await this.get<{ flags?: number }>("/applications/@me")).flags ?? 0;
  }

  async botId(): Promise<string> {
    return (await this.get<{ id: string }>("/users/@me")).id;
  }

  async channel(id: string): Promise<DiscordChannel> {
    return this.get<DiscordChannel>(`/channels/${id}`);
  }

  async guildOf(channel: string): Promise<string> {
    const found = await this.get<{ guild_id?: string }>(`/channels/${channel}`);
    if (found.guild_id === undefined)
      throw new DiscordError(`Channel ${channel} is not in a server.`);
    return found.guild_id;
  }

  /** The server's active threads; Discord lists them for the whole server. */
  async activeThreads(guild: string): Promise<DiscordThread[]> {
    return (await this.get<{ threads: DiscordThread[] }>(`/guilds/${guild}/threads/active`))
      .threads;
  }

  /** A channel's messages, newest first, or only those after `after` when it is given. */
  async messages(channel: string, limit = 50, after?: string): Promise<DiscordMessage[]> {
    return this.get<DiscordMessage[]>(
      `/channels/${channel}/messages?limit=${String(limit)}${after === undefined ? "" : `&after=${after}`}`,
    );
  }

  /** A channel's messages, newest first, from before `before` when it is given. */
  async messagesBefore(channel: string, limit = 100, before?: string): Promise<DiscordMessage[]> {
    return this.get<DiscordMessage[]>(
      `/channels/${channel}/messages?limit=${String(limit)}${before === undefined ? "" : `&before=${before}`}`,
    );
  }

  /** A channel's archived public threads, newest first. */
  async archivedThreads(channel: string, limit = 50): Promise<DiscordThread[]> {
    return (
      await this.get<{ threads: DiscordThread[] }>(
        `/channels/${channel}/threads/archived/public?limit=${String(limit)}`,
      )
    ).threads;
  }
}
