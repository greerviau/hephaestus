import { z } from "zod";
import { MAX_TITLE_LENGTH } from "../config/store.js";
import { sameRepo } from "../config/document.js";
import { type Database, transaction } from "../store.js";
import type { ThreadEvents } from "../t3/events.js";
import { issueKey, type Intake, type TrackedIssue } from "./intake.js";
import type { TaskStore } from "./tasks.js";
import { tool } from "./tool.js";

type ScriptState = "draft" | "filed" | "rejected";

/** Who the issues approved proposals file are recorded as filed by. */
const FILER = "improver";

/** A project script the improver suggests, which waits for the owner to approve or reject it. */
export interface ScriptProposal {
  id: number;
  repo: string;
  title: string;
  /** Why the script is worth writing, in a few sentences. */
  message: string;
  /** What the script does. */
  purpose: string;
  inputs: string;
  outputs: string;
  /** Where in the project the script would live, such as scripts/check-links.sh. */
  path: string;
  /** The minutes or tokens the script would save, and how that was counted. */
  saves: string;
  /** The project's scripts that were checked, and why none of them does this. */
  checked: string;
  /** The tasks whose threads show the repeated work. */
  tasks: number[];
  state: ScriptState;
  /** The issue approving it filed on the project; null until then. */
  issueNumber: number | null;
  /** When an approval started filing its issue; null until one did. */
  filingAt: string | null;
  createdAt: string;
  decidedAt: string | null;
}

interface Evidence {
  environmentId: string;
  threadId: string;
  note: string;
}

interface Row {
  id: number;
  repo: string;
  title: string;
  message: string;
  purpose: string;
  inputs: string;
  outputs: string;
  path: string;
  saves: string;
  checked: string;
  tasks: string;
  state: ScriptState;
  issue_number: number | null;
  filing_at: string | null;
  created_at: string;
  decided_at: string | null;
}

const COLUMNS =
  "id, repo, title, message, purpose, inputs, outputs, path, saves, checked, tasks, state, issue_number, filing_at, created_at, decided_at";

function toProposal(row: Row): ScriptProposal {
  return {
    id: row.id,
    repo: row.repo,
    title: row.title,
    message: row.message,
    purpose: row.purpose,
    inputs: row.inputs,
    outputs: row.outputs,
    path: row.path,
    saves: row.saves,
    checked: row.checked,
    tasks: JSON.parse(row.tasks) as number[],
    state: row.state,
    issueNumber: row.issue_number,
    filingAt: row.filing_at,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

/** The arguments of propose_script. */
const SCRIPT = {
  repo: z.string().describe("owner/repo of the factory project the script is for"),
  title: z
    .string()
    .trim()
    .min(1)
    .max(MAX_TITLE_LENGTH)
    .describe(
      `a short name for the script, at most ${String(MAX_TITLE_LENGTH)} characters, such as "Add a script that checks doc links"`,
    ),
  message: z
    .string()
    .trim()
    .min(1)
    .describe("the repeated work the script replaces and why it is worth a script"),
  purpose: z.string().trim().min(1).describe("what the script does, step by step"),
  inputs: z.string().trim().min(1).describe("what the script takes, such as arguments or files"),
  outputs: z.string().trim().min(1).describe("what the script gives, such as a report or a file"),
  path: z
    .string()
    .trim()
    .min(1)
    .describe("where in the project the script would live, such as scripts/check-links.sh"),
  saves: z
    .string()
    .trim()
    .min(1)
    .describe("the minutes or tokens the script would save, from the threads cited"),
  checked: z
    .string()
    .trim()
    .min(1)
    .describe(
      "the project's scripts you read, such as package.json scripts and the scripts folder, and why none of them does this",
    ),
  tasks: z
    .array(z.number().int().positive())
    .min(2)
    .describe("the tasks of this project that repeated the work, by number; at least two"),
  evidence: z
    .array(
      z.object({
        environment_id: z.string(),
        thread_id: z.string(),
        note: z.string().optional(),
      }),
    )
    .min(1)
    .describe("the threads of those tasks that show the repeated work"),
};

type NewScript = z.infer<z.ZodObject<typeof SCRIPT>>;

/** The issue body that approving a proposal files on its project. */
function issueBody(
  proposal: ScriptProposal,
  evidence: readonly Evidence[],
  tasks: TaskStore,
): string {
  const cited = proposal.tasks.map((id) => {
    const issue = tasks.find(id)?.issueNumber;
    return issue === null || issue === undefined
      ? `task ${String(id)}`
      : `task ${String(id)} (#${String(issue)})`;
  });
  return [
    proposal.message,
    "",
    "## Script",
    "",
    proposal.purpose,
    "",
    `- Inputs: ${proposal.inputs}`,
    `- Outputs: ${proposal.outputs}`,
    `- Where: \`${proposal.path}\``,
    `- Saves: ${proposal.saves}`,
    "",
    "## Existing scripts",
    "",
    proposal.checked,
    "",
    "## Evidence",
    "",
    `The same work repeated in ${cited.join(", ")}, in threads ${evidence.map((item) => `\`${item.threadId}\``).join(", ")}.`,
    "",
    "## Acceptance criteria",
    "",
    `- \`${proposal.path}\` does what the Script section says, with the inputs and outputs it names.`,
    "- The project's docs say when to run it.",
    "",
  ].join("\n");
}

/**
 * The project scripts the improver suggests. Each waits for the owner, and approving one files an
 * issue on its project, which intake admits as ordinary work; until then nothing reaches the
 * project.
 */
export class ScriptProposals {
  private readonly now: () => Date;
  /** Approvals filing now, so a second click cannot file the issue twice. */
  private readonly filing = new Set<number>();

  constructor(
    private readonly options: {
      db: Database;
      tasks: TaskStore;
      events: ThreadEvents;
      intake: Pick<Intake, "fileIssue" | "filedMatching">;
      now?: () => Date;
    },
  ) {
    this.now = options.now ?? (() => new Date());
  }

  private get db(): Database {
    return this.options.db;
  }

  /** Records a suggestion as a draft; it refuses one whose tasks or threads do not show the work. */
  propose(input: NewScript): ScriptProposal {
    const ids = [...new Set(input.tasks)];
    if (ids.length < 2) {
      throw new Error(
        "A script proposal needs at least two tasks that repeated the work; work done once is not worth a script.",
      );
    }
    const tasks = ids.map((id) => this.options.tasks.get(id));
    const other = tasks.find((task) => !sameRepo(task.repo, input.repo));
    if (other !== undefined) {
      throw new Error(
        `Task ${String(other.id)} is on ${other.repo}, not ${input.repo}. Cite only tasks of the project the script is for.`,
      );
    }
    for (const item of input.evidence) {
      const thread = this.options.events.thread(item.environment_id, item.thread_id);
      if (thread === undefined || thread.kind === "setup") {
        throw new Error(`Evidence ${item.thread_id} is not a factory thread.`);
      }
      if (thread.taskId === null || !ids.includes(Number(thread.taskId))) {
        throw new Error(`Evidence ${item.thread_id} is not a thread of the tasks cited.`);
      }
    }
    const repo = tasks[0]?.repo ?? input.repo;
    const id = transaction(this.db, () => {
      const { lastInsertRowid } = this.db
        .prepare(
          `INSERT INTO script_proposals (repo, title, message, purpose, inputs, outputs, path, saves, checked, tasks, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          repo,
          input.title,
          input.message,
          input.purpose,
          input.inputs,
          input.outputs,
          input.path,
          input.saves,
          input.checked,
          JSON.stringify(ids),
          this.now().toISOString(),
        );
      const insert = this.db.prepare(
        "INSERT INTO script_evidence (proposal_id, environment_id, thread_id, note) VALUES (?, ?, ?, ?)",
      );
      for (const item of input.evidence) {
        insert.run(lastInsertRowid, item.environment_id, item.thread_id, item.note ?? "");
      }
      return lastInsertRowid;
    });
    return this.get(id);
  }

  get(id: number): ScriptProposal {
    const found = this.find(id);
    if (found === undefined) throw new Error(`There is no script proposal ${String(id)}.`);
    return found;
  }

  find(id: number): ScriptProposal | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM script_proposals WHERE id = ?`).get(id) as
      Row | undefined;
    return row === undefined ? undefined : toProposal(row);
  }

  /** The proposals that wait for the owner, newest first. */
  waiting(): ScriptProposal[] {
    return this.settle(
      (
        this.db
          .prepare(`SELECT ${COLUMNS} FROM script_proposals WHERE state = 'draft' ORDER BY id DESC`)
          .all() as Row[]
      ).map(toProposal),
    );
  }

  /**
   * Marks filed each draft whose approval started filing and whose issue intake has since
   * recorded, as a poll does after a filing lost its reply, and returns the drafts left. The issue
   * must have the draft's project, title, and body, and no other proposal may hold it; drafts take
   * issues in the order their filings started.
   */
  private settle(drafts: readonly ScriptProposal[]): ScriptProposal[] {
    const started = drafts
      .filter((draft) => draft.filingAt !== null)
      .sort((a, b) => (a.filingAt ?? "").localeCompare(b.filingAt ?? "") || a.id - b.id);
    if (started.length === 0) return [...drafts];
    const matches = this.options.intake.filedMatching(
      FILER,
      started.map((draft) => ({ repo: draft.repo, ...this.issue(draft.id) })),
    );
    const numbers = [...new Set(matches.flat().map((issue) => issue.number))];
    if (numbers.length === 0) return [...drafts];
    const held = new Set(
      (
        this.db
          .prepare(
            `SELECT repo, issue_number AS number FROM script_proposals
             WHERE issue_number IN (${numbers.map(() => "?").join(", ")}) AND state = 'filed'`,
          )
          .all(...numbers) as { repo: string; number: number }[]
      ).map(issueKey),
    );
    const settled = new Map<number, number>();
    started.forEach((draft, index) => {
      const issue = matches[index]?.find((each) => !held.has(issueKey(each)));
      if (issue === undefined) return;
      held.add(issueKey(issue));
      settled.set(draft.id, issue.number);
    });
    if (settled.size === 0) return [...drafts];
    const at = this.now().toISOString();
    const update = this.db.prepare(
      "UPDATE script_proposals SET state = 'filed', issue_number = ?, decided_at = ? WHERE id = ? AND state = 'draft'",
    );
    transaction(this.db, () => {
      for (const [id, number] of settled) update.run(number, at, id);
    });
    return drafts.filter((draft) => !settled.has(draft.id));
  }

  /** The threads a proposal cites, in the order it cited them. */
  evidence(id: number): Evidence[] {
    return this.db
      .prepare(
        "SELECT environment_id AS environmentId, thread_id AS threadId, note FROM script_evidence WHERE proposal_id = ? ORDER BY rowid",
      )
      .all(id) as Evidence[];
  }

  /** The issue approving the proposal would file, as GitHub would show it. */
  issue(id: number): { title: string; body: string } {
    const proposal = this.get(id);
    return {
      title: proposal.title,
      body: issueBody(proposal, this.evidence(id), this.options.tasks),
    };
  }

  /**
   * Files the proposal's issue on its project, which intake admits as a task, and marks the
   * proposal filed. A failed filing leaves it a draft, so the owner can approve it again.
   */
  async approve(id: number): Promise<TrackedIssue> {
    const found = this.get(id);
    // An earlier approval whose reply was lost may have filed the issue already.
    const proposal = this.settle([found]).length === 0 ? this.get(id) : found;
    this.assertDraft(proposal);
    if (this.filing.has(id)) {
      throw new Error(`Script proposal ${String(id)} is being filed now.`);
    }
    this.filing.add(id);
    try {
      // Marked before filing, so a filing whose reply is lost can be matched to this proposal.
      this.db
        .prepare("UPDATE script_proposals SET filing_at = ? WHERE id = ?")
        .run(this.now().toISOString(), id);
      const { title, body } = this.issue(id);
      const issue = await this.options.intake.fileIssue(FILER, proposal.repo, title, body);
      this.db
        .prepare(
          "UPDATE script_proposals SET state = 'filed', issue_number = ?, decided_at = ? WHERE id = ?",
        )
        .run(issue.number, this.now().toISOString(), id);
      return issue;
    } finally {
      this.filing.delete(id);
    }
  }

  reject(id: number): void {
    const found = this.get(id);
    // A poll may have recorded the issue of an approval whose reply was lost.
    const proposal = this.settle([found]).length === 0 ? this.get(id) : found;
    this.assertDraft(proposal);
    if (this.filing.has(id)) {
      throw new Error(`Script proposal ${String(id)} is being filed now.`);
    }
    this.db
      .prepare("UPDATE script_proposals SET state = 'rejected', decided_at = ? WHERE id = ?")
      .run(this.now().toISOString(), id);
  }

  private assertDraft(proposal: ScriptProposal): void {
    if (proposal.state !== "draft") {
      throw new Error(
        `Script proposal ${String(proposal.id)} is ${proposal.state}; only one that waits for you can be decided.`,
      );
    }
  }
}

/** The tool that suggests a project script, which the owner approves before anything is filed. */
export const SCRIPT_TOOLS = [
  tool({
    name: "propose_script",
    description:
      "Propose one script for a factory project, to replace a manual, deterministic process that threads of at least two of its tasks repeated. Read the project's existing scripts first, with list_project_files and read_project_file, and propose none that one of them covers. Nothing is filed until the owner approves it; approving files an issue on the project for the script, which becomes ordinary work.",
    shape: SCRIPT,
    roles: ["improver"],
    readOnly: false,
    run: (input, { scripts }) => {
      const proposal = scripts.propose(input);
      return {
        proposal: proposal.id,
        repo: proposal.repo,
        title: proposal.title,
        state: proposal.state,
      };
    },
  }),
];
