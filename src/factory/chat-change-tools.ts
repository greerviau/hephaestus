import { z } from "zod";
import type { ChatChange } from "./chat-changes.js";
import { tool } from "./tool.js";

/**
 * What the call log keeps of a call's arguments. A proposed change's text is
 * kept with its change record only when it passed the secret check, so the log
 * keeps just its size.
 */
export function redactChangeArgs(name: string, args: unknown): unknown {
  if (name !== "propose_change" || typeof args !== "object" || args === null) return args;
  const { content, ...rest } = args as Record<string, unknown>;
  return typeof content === "string"
    ? { ...rest, content: `<${String(content.length)} characters>` }
    : args;
}

function present(change: ChatChange): Record<string, unknown> {
  return {
    change_id: change.id,
    target: change.target,
    summary: change.summary,
    state: change.state,
    conversation: change.conversation,
    proposed_at: change.proposedAt,
    approval: change.approval,
    applied_at: change.appliedAt,
    version: change.version,
    error: change.error,
    reverted_at: change.revertedAt,
    revert_version: change.revertVersion,
  };
}

const COMMUNICATOR = ["communicator"] as const;
const conversation = z.string().min(1);

/**
 * The tools for changing the factory's own config from a chat; their logic is in `ChatChanges`.
 * Their descriptions carry the flow, because they are all the agent reads: propose, show the diff,
 * wait for the person, then apply.
 */
export const CHANGE_TOOLS = [
  tool({
    name: "list_targets",
    description:
      "Use this when a person wants to change the factory's own skills, instructions, instructions for a role, or settings, or add, edit, or remove an audit of a project. Lists what can be changed from chat and the form of each target, and the presets a new audit can start from: copy a preset's name, goal, and evidence into the new audit's JSON. Nothing else can be changed, not a project's merge policy or its other settings, and never a secret or credential, so refuse a request for anything else and say why. Do not file an issue for such a change.",
    shape: {},
    roles: COMMUNICATOR,
    readOnly: true,
    run: (_args, { changes }) => changes.targets(),
  }),
  tool({
    name: "read_target",
    description:
      "The current text of one editable target, so the person can see it and you can edit it: a skill file, an instruction, a role's own instructions, a setting (as JSON), or an audit (as JSON).",
    shape: { target: z.string().describe("for example skill:triage/SKILL.md") },
    roles: COMMUNICATOR,
    readOnly: true,
    run: ({ target }, { changes }) => changes.read(target),
  }),
  tool({
    name: "propose_change",
    description:
      "Propose a new text for one editable target. It writes nothing. It returns the exact diff. You must post that diff in the chat as given, in a code block, and ask the person whether to apply it. Never apply in the same turn that you propose.",
    shape: {
      target: z.string().describe("what to change, as list_targets shows"),
      content: z
        .string()
        .describe(
          "the whole new text; for a setting, its new JSON value; for an audit, its whole JSON object, or empty text to remove it",
        ),
      summary: z.string().min(1).describe("one line: what changes and why"),
      conversation: z.string().min(1).describe("an id or link for this chat conversation"),
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: ({ target, content, summary, conversation }, { changes }) => {
      const { change, diff } = changes.propose({ target, content, summary, conversation });
      return {
        change_id: change.id,
        target: change.target,
        diff,
        next: "Post this diff exactly as given, in a code block, and ask the person whether to apply it. Call apply_change only after they approve in this conversation, and decline_change if they decline. If they say nothing, do nothing.",
      };
    },
  }),
  tool({
    name: "apply_change",
    description:
      "Apply a proposed change, but only after the person explicitly approved that diff in the same conversation; quote their message as the approval. It is checked, then a setting or an audit is saved and applies at once, and anything else is saved as a config version and deployed. Tell the person the result, including any error it returns.",
    shape: {
      change_id: z.number().int(),
      conversation: z.string().min(1).describe("the conversation the diff was shown in"),
      approval: z.string().min(1).describe("the person's message approving the change, quoted"),
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: async ({ change_id, conversation, approval }, { changes }) => {
      const { change, warning } = await changes.apply({ id: change_id, conversation, approval });
      return { ...present(change), ...(warning === undefined ? {} : { warning }) };
    },
  }),
  tool({
    name: "decline_change",
    description: "Record that the person declined a proposed change. Nothing is written.",
    shape: { change_id: z.number().int(), conversation },
    roles: COMMUNICATOR,
    readOnly: false,
    run: ({ change_id, conversation }, { changes }) =>
      present(changes.decline({ id: change_id, conversation })),
  }),
  tool({
    name: "list_changes",
    description:
      "The changes proposed and applied from chat, newest first, with their state, conversation, and config version, which is null for a setting or an audit. Use it to find the change a person wants undone.",
    shape: {},
    roles: COMMUNICATOR,
    readOnly: true,
    run: (_args, { changes }) => changes.list().map(present),
  }),
  tool({
    name: "revert_change",
    description:
      "Put an applied change back as it was, only when the person asks for that; quote their request. A setting or an audit is put back at once, and anything else is saved and deployed as a new config version. It is refused when the target has changed since.",
    shape: {
      change_id: z.number().int(),
      conversation,
      request: z.string().min(1).describe("the person's message asking for the revert, quoted"),
    },
    roles: COMMUNICATOR,
    readOnly: false,
    run: async ({ change_id, conversation, request }, { changes }) => {
      const { change, diff, warning } = await changes.revert({
        id: change_id,
        conversation,
        request,
      });
      return { ...present(change), diff, ...(warning === undefined ? {} : { warning }) };
    },
  }),
];
