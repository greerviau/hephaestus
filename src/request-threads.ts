import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "./store.js";
import { compareIds, DiscordApi, type Fetch } from "./discord.js";
import { SlackApi, tsOrder } from "./slack.js";
import {
  CHANGES_REQUESTED_DETAIL,
  MERGE_CONFLICT_DETAIL,
  UNPARKED_DETAIL,
  type Task,
  type TaskEvent,
  type TaskStore,
  evidenceRefFor,
} from "./factory/tasks.js";
import { prUrl, type GitHub } from "./factory/github.js";
import type { Stage } from "./hermes/board.js";
import { getMeta, setMeta } from "./meta.js";
import { statusReaction } from "./status-reactions.js";
import { utcMinute } from "./time.js";
import type { Messaging } from "./messaging.js";

/** The line a reply in a request's thread carries, which ties the thread to the issue. */
export function trackingLine(repo: string, number: number): string {
  return `Tracking ${repo}#${String(number)}`;
}

/** A tracking line on its own line, perhaps in backticks; quoted text inside a sentence does not count. */
const TRACKING = /^[ \t>*_-]*`?Tracking ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)`?[ \t.*_]*$/gm;
const CURSOR_KEY = "request_threads_event";
/** Stages whose PR is open or merged, where a late thread is shown the evidence. */
const EVIDENCE_STAGES = new Set<Task["stage"]>(["Reviewing", "Merging", "Validating", "Done"]);

/** The PR and head an event names, as the pipeline writes them: `PR #N at <sha>`. */
function namedPr(detail: string): { number: number; head: string } | undefined {
  const match = /^PR #(\d+) at ([0-9a-f]+)/.exec(detail);
  return match?.[1] === undefined || match[2] === undefined
    ? undefined
    : { number: Number(match[1]), head: match[2] };
}

/** Whether a PR an event names was put up before: never, at another head, or at this head. */
type PrHistory = "new" | "updated" | "same";

interface RequestThreadsOptions {
  db: Database;
  /** This install's id, which scopes each task's evidence ref. */
  install: string;
  tasks: Pick<TaskStore, "get" | "list">;
  messaging: Pick<Messaging, "credentials" | "sendTo">;
  github: Pick<GitHub, "evidence">;
  dashboardUrl: () => string;
  fetcher?: Fetch;
  now?: () => Date;
}

/** Platforms whose request threads Hephaestus follows. */
type ThreadPlatform = "discord" | "slack";

interface Thread {
  platform: ThreadPlatform;
  /** A Discord thread's ID, or a Slack channel and its thread's first message, as `C123:<ts>`. */
  chat: string;
}

/** A message in a request thread: its cursor, which orders it in the thread, its author, and its text. */
interface ThreadMessage {
  cursor: string;
  author: string;
  text: string;
}

/** A request thread a platform found, with where its read cursor is saved and how to read it. */
interface FoundThread {
  thread: Thread;
  /** The meta key that holds the cursor of the newest message read. */
  seenKey: string;
  /** The thread as a failed read names it in the log. */
  label: string;
  /** True when the platform shows the thread has nothing after `seen`, so it is not read. */
  unchanged?: (seen: string) => boolean;
  /** The thread's messages after `seen`; a platform may also return older ones, which are dropped. */
  read: (seen: string | undefined) => Promise<ThreadMessage[]>;
}

/** What a platform supplies to ingestion: how its cursors order, and the threads to read. */
interface ThreadSource {
  /** Whether cursor `a` comes after cursor `b`. */
  after: (a: string, b: string) => boolean;
  /**
   * The bot's own ID and the threads to read, or undefined when the platform is not set up.
   * A part that cannot be listed does not stop the rest; its error is thrown after them.
   */
  discover: () => Promise<
    { botId: string; threads: Iterable<FoundThread> | AsyncIterable<FoundThread> } | undefined
  >;
}

/**
 * Discord's request threads: a request is a mention, which Hermes answers in a thread of
 * its own, so the threads of every channel the bot reads are looked at.
 */
function discordSource(options: RequestThreadsOptions): ThreadSource {
  let bot: { token: string; anchor: string; id: string; guild: string } | undefined;
  return {
    after: (a, b) => compareIds(a, b) > 0,
    discover: async () => {
      const credentials = options.messaging.credentials("discord");
      // The status channel is in the bot's server, which holds the threads.
      const anchor = credentials?.status ?? credentials?.reads[0];
      if (credentials === undefined || anchor === undefined) return undefined;
      if (!credentials.readAll && credentials.reads.length === 0) return undefined;
      const api = new DiscordApi(credentials.token, options.fetcher);
      if (bot?.token !== credentials.token || bot.anchor !== anchor) {
        bot = {
          token: credentials.token,
          anchor,
          id: await api.botId(),
          guild: await api.guildOf(anchor),
        };
      }
      const reads = new Set(credentials.reads);
      const threads = (await api.activeThreads(bot.guild)).filter(
        (thread) =>
          credentials.readAll || (thread.parent_id !== null && reads.has(thread.parent_id)),
      );
      return {
        botId: bot.id,
        threads: threads.map((thread): FoundThread => ({
          thread: { platform: "discord", chat: thread.id },
          seenKey: `thread_seen_${thread.id}`,
          label: `thread ${thread.id}`,
          read: async (seen) =>
            (await api.messages(thread.id, { after: seen }, 50)).map((message) => ({
              cursor: message.id,
              author: message.author.id,
              text: message.content,
            })),
        })),
      };
    },
  };
}

/** Slack's request threads: a request is answered in a thread in any channel the bot reads. */
function slackSource(options: RequestThreadsOptions): ThreadSource {
  let bot: { token: string; id: string } | undefined;
  return {
    after: (a, b) => tsOrder(a) > tsOrder(b),
    discover: async () => {
      const credentials = options.messaging.credentials("slack");
      if (credentials === undefined) return undefined;
      const api = new SlackApi(credentials.token, options.fetcher);
      if (bot?.token !== credentials.token) {
        bot = { token: credentials.token, id: await api.botId() };
      }
      const channels = credentials.readAll
        ? await api.memberChannels()
        : [...new Set([credentials.request, ...credentials.reads])].filter(
            (channel): channel is string => channel !== undefined,
          );
      return { botId: bot.id, threads: slackThreads(api, channels) };
    },
  };
}

/** The threads under each channel's newest 100 messages, each read again only when it has new replies. */
async function* slackThreads(api: SlackApi, channels: string[]): AsyncGenerator<FoundThread> {
  const failures: unknown[] = [];
  for (const channel of channels) {
    let history;
    try {
      history = (await api.history(channel, { limit: 100 })).messages;
    } catch (error) {
      failures.push(error);
      continue;
    }
    const roots = history.filter(
      (message) => message.thread_ts === message.ts && (message.reply_count ?? 0) > 0,
    );
    for (const root of roots) {
      yield {
        thread: { platform: "slack", chat: `${channel}:${root.ts}` },
        seenKey: `slack_thread_seen_${channel}_${root.ts}`,
        label: `Slack thread ${root.ts}`,
        unchanged: (seen) =>
          root.latest_reply !== undefined && tsOrder(root.latest_reply) <= tsOrder(seen),
        // Slack may include the thread's first message whatever the bound.
        read: async (seen) =>
          (await api.replies(channel, root.ts, { oldest: seen })).messages.map((message) => ({
            cursor: message.ts,
            author: message.user ?? "",
            text: message.text ?? "",
          })),
      };
    }
  }
  if (failures.length > 0) throw failures[0];
}

/**
 * Follows each request made in the chat through its work. A request's thread
 * is found by the tracking line the factory posts in it after filing the
 * issue, and each milestone of the issue's task is posted there: work
 * started, PR opened with any evidence the engineer pushed, review results,
 * merged, checks passed on the default branch, reverted, and anything that
 * needs the owner.
 */
export class RequestThreads {
  private readonly now: () => Date;
  private readonly sources: ThreadSource[];

  constructor(private readonly options: RequestThreadsOptions) {
    this.now = options.now ?? (() => new Date());
    this.sources = [discordSource(options), slackSource(options)];
  }

  private get db(): Database {
    return this.options.db;
  }

  /**
   * One pass of the service: finds new request threads, then posts progress. They run one
   * after the other, as `follow` needs, and a failure to find threads does not hold up progress.
   */
  async tick(): Promise<void> {
    try {
      await this.link();
    } catch (error) {
      console.error("Finding request threads failed", error);
    }
    await this.progress();
  }

  /**
   * Finds request threads on each platform whose tracking line names
   * an issue not yet followed. A platform that cannot be read does not stop the
   * others; its error is thrown once they are done.
   */
  async link(): Promise<void> {
    const failures: unknown[] = [];
    for (const source of this.sources) {
      try {
        await this.ingest(source);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  /**
   * Reads each thread a platform finds from the last message seen, so a request that files a
   * second issue later is followed for that one too, and follows every issue the bot tracks there.
   */
  private async ingest(source: ThreadSource): Promise<void> {
    const found = await source.discover();
    if (found === undefined) return;
    for await (const item of found.threads) {
      const seen = getMeta(this.db, item.seenKey);
      if (seen !== undefined && item.unchanged?.(seen) === true) continue;
      let messages;
      try {
        messages = await item.read(seen);
      } catch (error) {
        // One thread the bot cannot read does not stop the others.
        console.error(`Reading ${item.label} failed`, error);
        continue;
      }
      const fresh = messages.filter(
        (message) => seen === undefined || source.after(message.cursor, seen),
      );
      // Only the bot's own words count, so nobody else can point the factory at a thread.
      for (const message of fresh) {
        if (message.author !== found.botId) continue;
        for (const match of message.text.matchAll(TRACKING)) {
          if (match[1] === undefined || match[2] === undefined) continue;
          await this.follow(match[1], Number(match[2]), item.thread);
        }
      }
      const newest = fresh.reduce<string | undefined>(
        (top, message) =>
          top === undefined || source.after(message.cursor, top) ? message.cursor : top,
        seen,
      );
      if (newest !== undefined) setMeta(this.db, item.seenKey, newest);
    }
  }

  /**
   * Starts following an issue in a thread, and catches the thread up on its task at once.
   * No progress pass may run meanwhile, or a step could be posted before the catch-up and
   * again in it; `tick` runs link and progress one after the other.
   */
  async follow(repo: string, number: number, thread: Thread): Promise<void> {
    // Only an issue Hephaestus tracks can be followed, so a stray line cannot claim another repo's.
    const tracked = this.db
      .prepare("SELECT repo FROM issues WHERE repo = ? COLLATE NOCASE AND number = ?")
      .get(repo, number) as { repo: string } | undefined;
    if (tracked === undefined) return;
    repo = tracked.repo;
    // Events up to now are covered by the catch-up, once it is sent; until then every one is posted.
    const newest =
      (this.db.prepare("SELECT MAX(id) AS id FROM task_events").get() as { id: number | null })
        .id ?? 0;
    const result = this.db
      .prepare(
        `INSERT INTO chat_threads (repo, number, platform, chat, linked_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo, number) DO NOTHING`,
      )
      .run(repo, number, thread.platform, thread.chat, this.now().toISOString());
    if (result.changes === 0) return;
    const task = this.options.tasks
      .list()
      .find(
        (item) => item.repo.toLowerCase() === repo.toLowerCase() && item.issueNumber === number,
      );
    if (task !== undefined) await this.showStatus(thread, task.stage);
    const sent = await this.post(
      thread,
      `Following ${repo}#${String(number)}${task === undefined ? "." : `: ${stageText(task, this.options.dashboardUrl())}`} Progress shows up here.`,
    );
    if (!sent) return;
    this.db
      .prepare("UPDATE chat_threads SET after_event = ? WHERE repo = ? AND number = ?")
      .run(newest, repo, number);
    // A task past opening its PR, and not sent back or stopped, may have evidence the thread has not seen.
    if (task !== undefined && task.prNumber !== null && EVIDENCE_STAGES.has(task.stage)) {
      await this.postEvidence(thread, task);
    }
  }

  /** Posts the milestones of followed tasks that happened since the last pass. */
  async progress(): Promise<void> {
    const last = getMeta(this.db, CURSOR_KEY);
    const newest =
      (this.db.prepare("SELECT MAX(id) AS id FROM task_events").get() as { id: number | null })
        .id ?? 0;
    // On the first pass nothing earlier is posted; threads start from their tracking line.
    if (last === undefined) setMeta(this.db, CURSOR_KEY, String(newest));
    const events =
      last === undefined
        ? []
        : (this.db
            .prepare(
              "SELECT id, task_id AS taskId, at, kind, detail FROM task_events WHERE id > ? ORDER BY id LIMIT 200",
            )
            .all(Number(last)) as TaskEvent[]);
    // Each thread's newest stage in this batch, so a backlog swaps its reaction once.
    const statuses = new Map<string, { thread: Thread; stage: Stage }>();
    for (const event of events) {
      const task = this.options.tasks.get(event.taskId);
      const followed =
        task.issueNumber === null ? undefined : this.threadFor(task.repo, task.issueNumber);
      const thread = followed !== undefined && event.id > followed.after ? followed : undefined;
      const text =
        thread === undefined
          ? undefined
          : milestone(event, task, this.options.dashboardUrl(), this.prHistory(event));
      if (thread !== undefined && text !== undefined) await this.post(thread, text);
      const stage = stageOf(event);
      if (thread !== undefined && stage !== undefined) statuses.set(thread.chat, { thread, stage });
      // Saved before the evidence, so a failure there cannot hold the feed on this event.
      setMeta(this.db, CURSOR_KEY, String(event.id));
      const opened =
        event.kind === "stage:Reviewing" ||
        (event.kind === "stage:Merging" && event.detail.includes("needs no review"));
      if (thread !== undefined && text !== undefined && (opened || event.kind === "stage:Done")) {
        await this.postEvidence(thread, task);
      }
    }
    for (const { thread, stage } of statuses.values()) await this.showStatus(thread, stage);
  }

  /**
   * Shows a task's stage as the one status reaction on a Slack thread's first message: the old
   * one comes off before the new one goes on. A failure is logged and never holds up the task.
   */
  private async showStatus(thread: Thread, stage: Stage): Promise<void> {
    if (thread.platform !== "slack") return;
    const key = `slack_reaction_${thread.chat}`;
    const shown = getMeta(this.db, key) || undefined;
    const wanted = statusReaction(stage);
    if (wanted === shown) return;
    const credentials = this.options.messaging.credentials("slack");
    const split = thread.chat.indexOf(":");
    if (credentials === undefined || split < 0) return;
    const channel = thread.chat.slice(0, split);
    const ts = thread.chat.slice(split + 1);
    const api = new SlackApi(credentials.token, this.options.fetcher);
    try {
      if (shown !== undefined) {
        await api.unreact(channel, ts, shown);
        setMeta(this.db, key, "");
      }
      if (wanted !== undefined) {
        await api.react(channel, ts, wanted);
        setMeta(this.db, key, wanted);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`Setting the status reaction on Slack thread ${ts} failed: ${reason}`);
    }
  }

  /** Whether an earlier event of the task put up the PR this event names, and at which head. */
  private prHistory(event: TaskEvent): PrHistory {
    const named = namedPr(event.detail);
    if (named === undefined) return "new";
    const earlier = this.db
      .prepare(
        `SELECT detail FROM task_events WHERE task_id = ? AND id < ?
         AND kind IN ('stage:Reviewing', 'stage:Merging')`,
      )
      .all(event.taskId, event.id) as { detail: string }[];
    const heads = earlier
      .map((row) => namedPr(row.detail))
      .filter((pr) => pr?.number === named.number)
      .map((pr) => pr?.head);
    if (heads.length === 0) return "new";
    return heads.includes(named.head) ? "same" : "updated";
  }

  /** The thread following an issue, and the last event its catch-up covered. */
  private threadFor(repo: string, number: number): (Thread & { after: number }) | undefined {
    const row = this.db
      .prepare(
        "SELECT platform, chat, after_event AS after FROM chat_threads WHERE repo = ? AND number = ?",
      )
      .get(repo, number) as { platform: string; chat: string; after: number } | undefined;
    return row?.platform === "discord" || row?.platform === "slack"
      ? { platform: row.platform, chat: row.chat, after: row.after }
      : undefined;
  }

  /** Posts to a thread; only Hephaestus's own evidence lines may attach files. True when sent. */
  private async post(thread: Thread, text: string, attachments = false): Promise<boolean> {
    try {
      await this.options.messaging.sendTo(thread.platform, thread.chat, text, attachments);
      return true;
    } catch (error) {
      // A thread that cannot be reached loses this update; the dashboard still has it.
      console.error(`Posting to thread ${thread.chat} failed`, error);
      return false;
    }
  }

  /** Attaches the evidence the engineer pushed for the task, once per set of files. */
  private async postEvidence(thread: Thread, task: Task): Promise<void> {
    const key = `evidence_posted_${String(task.id)}`;
    let evidence;
    try {
      evidence = await this.options.github.evidence(
        task.repo,
        evidenceRefFor(task, this.options.install),
        getMeta(this.db, key),
      );
    } catch (error) {
      console.error(`Reading the evidence for task ${String(task.id)} failed`, error);
      return;
    }
    if (evidence === undefined || evidence === "unchanged" || evidence.files.length === 0) return;
    let folder: string | undefined;
    try {
      folder = mkdtempSync(join(tmpdir(), "hephaestus-evidence-"));
      let attached = 0;
      for (const file of evidence.files) {
        // Only the file's own name, short, so a path in the tree cannot write outside the folder.
        const name = file.name
          .replace(/[^A-Za-z0-9._-]/g, "_")
          .replace(/^\.+/, "_")
          .slice(-100);
        const path = join(folder, name);
        writeFileSync(path, file.data, { mode: 0o600 });
        if (await this.post(thread, `Evidence: ${name}\nMEDIA:${path}`, true)) attached += 1;
      }
      if (attached > 0) setMeta(this.db, key, evidence.tree);
    } catch (error) {
      console.error(`Attaching the evidence for task ${String(task.id)} failed`, error);
    } finally {
      if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
    }
  }
}

/** The stage an event moves its task to; a new task's `admitted` event puts it in Admitted. */
function stageOf(event: TaskEvent): Stage | undefined {
  if (event.kind === "admitted") return "Admitted";
  return event.kind.startsWith("stage:") ? (event.kind.slice("stage:".length) as Stage) : undefined;
}

/** A reason as a clause: trimmed, kept short, and without its final stop, which the caller adds. */
function sentence(reason: string): string {
  const text = reason.trim().replace(/[.!?]+$/, "");
  return text.length > 300 ? `${text.slice(0, 300)} (cut short; the task page has it all)` : text;
}

/** When a parked task comes back to the owner, as a UTC minute. */
function parkedUntil(task: Task): string {
  return task.deferUntil === null ? "later" : utcMinute(Date.parse(task.deferUntil));
}

/** What the task is doing now, in a few words, for a thread that starts following it late. */
function stageText(task: Task, dashboard: string): string {
  const why = task.reason === null ? "" : `: ${sentence(task.reason)}`;
  switch (task.stage) {
    case "Admitted":
      return "it is admitted and waiting to start.";
    case "Queued":
      return "it is queued and starts when a thread slot is free.";
    case "Implementing":
      return "the engineer is working on it.";
    case "Reviewing":
      return `PR #${String(task.prNumber ?? 0)} is in review.`;
    case "Merging":
      return "it is about to merge.";
    case "Validating":
      return "it merged, and checks are running on the default branch.";
    case "Reverting":
      return `its merge failed checks on the default branch, so it is being reverted${task.revertPr === null ? "" : ` with PR #${String(task.revertPr)}`}.`;
    case "Escalated":
      return task.escalatedTo === "owner"
        ? `it needs you${why}. ${dashboard}work/${String(task.id)}`
        : `it is waiting for a decision${why}.`;
    case "Parked":
      return `it is set aside until ${parkedUntil(task)}, when it comes back to you${why}.`;
    case "Done":
      return "it is done.";
    case "Abandoned":
      return `it was stopped${why}.`;
  }
}

/** The thread message for a task event, or undefined when the event is not a milestone. */
export function milestone(
  event: TaskEvent,
  task: Task,
  dashboard: string,
  /** Whether the PR was put up before, and whether at another head. */
  history: PrHistory = "new",
): string | undefined {
  const pr = (number: number | null): string =>
    number === null ? "the PR" : prUrl(task.repo, number);
  const detail = event.detail;
  // The PR the event names, which may be older than the task's current one in a backlog.
  const named = namedPr(detail)?.number ?? task.prNumber;
  switch (event.kind) {
    case "stage:Implementing":
      if (detail === "work started" || detail === "the lead restarted the work") {
        return "Work started.";
      }
      if (detail === CHANGES_REQUESTED_DETAIL) {
        return "The review asked for changes. The engineer is on them.";
      }
      if (detail === UNPARKED_DETAIL) return "Work goes on with your answer.";
      if (detail === MERGE_CONFLICT_DETAIL) {
        return "The PR conflicts with changes merged since it opened. The engineer is updating it.";
      }
      if (detail.includes("working on the issue again")) {
        return "The revert merged. Work on the issue starts again.";
      }
      return undefined;
    case "stage:Reviewing":
      return {
        new: `PR opened, now in review: ${pr(named)}`,
        updated: `The PR is updated and back in review: ${pr(named)}`,
        same: `The PR is back in review: ${pr(named)}`,
      }[history];
    case "stage:Merging":
      if (detail.includes("needs no review")) {
        return {
          new: `PR opened; it merges once its checks pass: ${pr(named)}`,
          updated: `The PR is updated; it merges once its checks pass: ${pr(named)}`,
          same: `The PR merges once its checks pass: ${pr(named)}`,
        }[history];
      }
      return detail.startsWith("approved") ? "The review approved it." : undefined;
    case "stage:Validating":
      return "Merged. Checks are running on the default branch.";
    case "stage:Done":
      return detail === "merged outside Hephaestus"
        ? "It was merged outside Hephaestus."
        : "Done: checks passed on the default branch.";
    case "stage:Reverting": {
      // Only the step that opens the revert; the owner's approval and its merge say nothing new.
      const revert = /opened revert PR #(\d+)$/.exec(detail)?.[1];
      return revert === undefined
        ? undefined
        : `Checks failed on the default branch after the merge, so it is being reverted with ${pr(Number(revert))}.`;
    }
    case "stage:Escalated":
      return detail.startsWith("to the owner")
        ? `This needs you: ${sentence(detail.replace(/^to the owner:\s*/, ""))}.\n${dashboard}work/${String(task.id)}`
        : undefined;
    // The lead handing a task it was given on to the owner.
    case "escalated:owner":
      return `This needs you: ${sentence(detail)}.\n${dashboard}work/${String(task.id)}`;
    case "stage:Parked": {
      const until = /^parked until (\d{4}-\d\d-\d\d \d\d:\d\d UTC)/.exec(detail)?.[1];
      return `Set aside. It comes back to you ${until === undefined ? "later" : `at ${until}`}.`;
    }
    case "stage:Abandoned":
      return `Stopped: ${task.reason ?? detail}.`;
    default:
      return undefined;
  }
}
