import {
  INSTRUCTION_SETS,
  instructionSet,
  isInstructionSet,
  skillDescription,
  skillFiles,
  skillPathProblem,
  skillProjects,
  skillUsers,
  withInstructionSet,
  withNewSkill,
  withSkillFile,
  withSkillRenamed,
  withoutSkill,
  type InstructionSetName,
} from "../config/agents.js";
import { MAX_SKILL_FILE_BYTES } from "../config/defaults.js";
import { ROLES } from "../config/document.js";
import { changeTools } from "../factory/mcp.js";
import {
  DELETION_RULES,
  DOCS_RULES,
  FRONTEND_EVIDENCE,
  SHIPPED_THREAD_TEXT,
  THREAD_RULES,
  branchRule,
  ownInstructions,
  shippedInstructions,
} from "../config/shipped.js";
import {
  ConfigValidationError,
  isSafeRelativePath,
  type FactoryConfig,
} from "../config/document.js";
import type { ConfigVersion } from "../config/store.js";
import {
  MAX_FORM_BYTES,
  STALE,
  baseOf,
  configPage,
  configTab,
  deployChoice,
  formText,
  problems,
  readForm,
  saveVersion,
  savedNotice,
  shownVersion,
  versionSaveBar,
} from "./config-page.js";
import type { FactoryPages } from "./factory.js";
import { saveHold } from "./versions.js";
import {
  callout,
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  field,
  fold,
  input,
  menu,
  pageHead,
  rowList,
  section,
  segmented,
  sentenceList,
  type Crumb,
} from "./html.js";
import { PLANNING_PATH } from "./model.js";
import { redirect, sendHtml, type Route, type RouteContext } from "./http.js";

const SETS: Record<InstructionSetName, { title: string; does: string }> = {
  ...ROLES,
  threads: {
    title: "Coding threads",
    does: "Added to every implement and review thread.",
  },
};

/** An instruction set's line on the Agents tab: what the agent does, what starts it, and the model it runs on. */
function agentLine(name: InstructionSetName): string {
  if (name === "threads") {
    return `The engineer and the reviewer. Each task's implement and review threads run as T3 threads on workers, not on this host's Hermes. ${escapeHtml(SETS.threads.does)} Runs on <a href="/config/models">the coding models</a>.`;
  }
  const { does, startedBy } = ROLES[name];
  const tools = changeTools(name)
    .map((tool) => `<code>${tool}</code>`)
    .join(", ");
  return `${escapeHtml(does)} Started by ${escapeHtml(startedBy)}. Changes things with ${tools}. Runs on <a href="${PLANNING_PATH}">the planning and chat model</a>.`;
}

const SEP = " &middot; ";
const AGENTS = "/config/agents";
const SKILL_NAME = "[A-Za-z0-9][A-Za-z0-9_.-]*";
const SKILL_FILE = "SKILL.md";
/** Form encoding at most triples a text's UTF-8 bytes, so this fits the largest file and the rest of the form. */
const MAX_TEXT_FORM_BYTES = 3 * MAX_SKILL_FILE_BYTES + MAX_FORM_BYTES;
const TEXT_LIMIT = `${String(MAX_SKILL_FILE_BYTES / 1024)} KB`;
const TEXT_TOO_LARGE = `The text is larger than ${TEXT_LIMIT}, the most one file holds.`;

function textTooLarge(back: string): { reason: string; back: string; backLabel: string } {
  return {
    reason: `One file holds at most ${TEXT_LIMIT} of text, and this form holds more.`,
    back,
    backLabel: "Back to the editor",
  };
}

function count(n: number, one: string): string {
  return `${String(n)} ${one}${n === 1 ? "" : "s"}`;
}

/** What loads a skill: each instruction set, then each project's threads. */
function loadedBy(config: FactoryConfig, skill: string): string[] {
  return [
    ...skillUsers(config, skill).map((user) => SETS[user].title),
    ...skillProjects(config, skill).map((repo) => `threads for ${repo}`),
  ];
}

function skillHref(name: string, file: string = SKILL_FILE): string {
  const path = `/config/skills/${encodeURIComponent(name)}`;
  return file === SKILL_FILE ? path : `${path}?file=${encodeURIComponent(file)}`;
}

/** A tall plain-text editor. The newline after the tag keeps a text's own first newline, which a browser would drop. */
function editor(id: string, label: string, text: string, hint?: string): string {
  return field(
    id,
    label,
    `<textarea id="${id}" class="config" name="text" spellcheck="false">\n${escapeHtml(text)}</textarea>`,
    hint === undefined ? {} : { hint },
  );
}

/**
 * The shipped instructions of a role or of the coding threads, which the page shows but cannot
 * change, and a note when the owner's text repeats some of them, as a config made by an
 * earlier install does.
 */
function shippedPart(name: InstructionSetName, text: string): string {
  const threads = name === "threads";
  const { dropped } = threads ? ownInstructions(text, SHIPPED_THREAD_TEXT) : ownInstructions(text);
  const who = threads ? "every thread" : "the role";
  const repeated =
    dropped === 0
      ? ""
      : callout(
          "info",
          "Some of your text repeats the shipped instructions",
          `${dropped === 1 ? "1 passage here repeats" : `${String(dropped)} passages here repeat`} instructions Hephaestus ships, so ${who} gets ${dropped === 1 ? "it" : "them"} only once. You can delete ${dropped === 1 ? "it" : "them"}.`,
        );
  const shipped = threads
    ? `${THREAD_RULES}\n\nAn implement thread's first message also gives it the task, the lead's brief, the branch, how to open the PR, and the result block to end with:\n\n${branchRule("<branch>")}\n\n${FRONTEND_EVIDENCE}\n\n${DOCS_RULES}\n\n${DELETION_RULES}\n\nA review thread's first message gives it the PR, the head commit to review, how to judge a revert, the same evidence, docs, and deletion rules, and its result block.`
    : shippedInstructions(name);
  const order = threads
    ? "A summary of what each thread's first message says."
    : "The role gets these first, then yours.";
  return `${fold(
    "Shipped with Hephaestus",
    `<p class="hint">${order} Read-only; they change when Hephaestus updates.</p><pre class="block">${escapeHtml(shipped)}</pre>`,
  )}${repeated}`;
}

/** The message and deploy choice of a dialog that saves a version. `id` keeps its fields apart from the page's own. */
function versionChoice(id: string, base: ConfigVersion): string {
  return `${input("message", "What changed (optional)", {
    id: `${id}-message`,
    required: false,
  })}${deployChoice(undefined)}<p class="hint">Builds on v${String(base.id)}.</p>`;
}

/** What a refused form comes back with. */
interface Refused {
  errors: string[];
  form?: URLSearchParams;
  /**
   * The editor form was built on an older version. Its text is shown beside
   * the editor, never in it: the form that comes back builds on the current
   * version, so its fields must hold what that version saved.
   */
  stale?: boolean;
}

/** The error a stale editor form comes back with. `saved` is escaped. */
function conflict(current: ConfigVersion, typed: URLSearchParams, saved: string): string {
  const parent = typed.get("parentId") ?? "";
  const from = /^\d{1,9}$/.test(parent) ? `version ${parent}` : "an older version";
  const id = String(current.id);
  return callout(
    "err",
    "Not saved: the config changed",
    `The config changed since the page was loaded. Version ${id} is now the current one, and this form was built from ${from}. The form now shows ${escapeHtml(saved)} saved in version ${id}. What you typed is under it and was not saved: copy what you still want into the form, then save.`,
  );
}

/** What the owner typed into a stale editor form, where it can be copied but not sent. `note` must be safe HTML. */
function typedText(typed: URLSearchParams, note?: string): string {
  return section({
    title: "What you typed",
    body: field(
      "typed-text",
      "Not saved. Copy what you still want from here.",
      // No name, so no form sends it; the newline keeps the text's own first one.
      `<textarea id="typed-text" class="config" readonly spellcheck="false">\n${escapeHtml(formText(typed, "text"))}</textarea>`,
      { hint: note },
    ),
  });
}

/**
 * The version a form that comes back builds on. A refused form that keeps
 * what was typed keeps the version it was built from, so a change made
 * meanwhile makes it stale; any other form builds on the current version.
 */
function builtFrom(current: ConfigVersion, kept: URLSearchParams | undefined): string {
  return kept?.get("parentId") ?? String(current.id);
}

/** Runs an edit of the config document; an edit the document refuses gives its reasons. */
function edit(run: () => FactoryConfig): { config: FactoryConfig } | { errors: string[] } {
  try {
    return { config: run() };
  } catch (error) {
    if (error instanceof ConfigValidationError) return { errors: error.problems };
    throw error;
  }
}

/** The Agents tab: each agent's instructions and the skills, with an editor for each. */
export function agentsRoutes(factory: FactoryPages): Route[] {
  const skill = `^/config/skills/(${SKILL_NAME})`;
  return [
    {
      method: "GET",
      path: /^\/config\/agents$/,
      handle: (context) => {
        list(context);
      },
    },
    {
      method: "GET",
      path: /^\/config\/agents\/([a-z]+)$/,
      handle: (context) => {
        showSet(context);
      },
    },
    { method: "POST", path: /^\/config\/agents\/([a-z]+)$/, handle: (context) => saveSet(context) },
    { method: "POST", path: /^\/config\/skills$/, handle: (context) => createSkill(context) },
    {
      method: "GET",
      path: new RegExp(`${skill}$`),
      handle: (context) => {
        showSkill(context);
      },
    },
    { method: "POST", path: new RegExp(`${skill}$`), handle: (context) => saveFile(context) },
    { method: "POST", path: new RegExp(`${skill}/files$`), handle: (context) => addFile(context) },
    {
      method: "POST",
      path: new RegExp(`${skill}/(rename|delete)$`),
      handle: (context) => renameOrDelete(context),
    },
  ];

  function notFound(context: RouteContext, what: string): void {
    const title = `No such ${what}`;
    sendHtml(
      context.response,
      404,
      configPage(
        context.shell,
        title,
        `${pageHead({ title })}${empty(`<a href="${AGENTS}">Back to agents</a>`)}`,
        crumbs("Not found"),
      ),
    );
  }

  function crumbs(last: string): Crumb[] {
    return [["Config", "/config"], ["Agents", AGENTS], [last]];
  }

  function list(context: RouteContext, refused?: Refused): void {
    const current = shownVersion(factory);
    if (current === undefined) {
      sendHtml(
        context.response,
        200,
        configTab(factory, context, "agents", empty("No config version yet.")),
      );
      return;
    }
    const config = current.document;
    const sets = INSTRUCTION_SETS.map((name) => {
      const loaded = instructionSet(config, name).skills.length;
      return {
        title: SETS[name].title,
        href: `${AGENTS}/${name}`,
        sub: agentLine(name),
        ...(loaded === 0 ? {} : { aside: `<span class="muted">${count(loaded, "skill")}</span>` }),
      };
    });
    const names = Object.keys(config.skills);
    const skills = names.map((name) => {
      const files = skillFiles(config, name) ?? {};
      const users = loadedBy(config, name);
      const description = skillDescription(files);
      return {
        title: name,
        href: skillHref(name),
        wholeRow: true,
        ...(description === undefined ? {} : { sub: escapeHtml(description) }),
        aside: `<span class="muted">${users.length === 0 ? "not used" : `used by ${users.join(", ")}`}${SEP}${count(Object.keys(files).length, "file")}</span>`,
      };
    });
    const typed = refused?.form;
    const newSkill = dialog({
      id: "new-skill",
      title: "New skill",
      body: `${input("name", "Name", {
        id: "new-skill-name",
        value: typed?.get("name") ?? "",
        hint: "Letters, digits, hyphens, dots, and underscores.",
        autofocus: true,
      })}${input("description", "When an agent should use it", {
        id: "new-skill-description",
        value: typed?.get("description") ?? "",
        required: false,
        hint: "One sentence agents read to decide whether to load it.",
      })}${versionChoice("new-skill", current)}`,
      action: "/config/skills",
      hold: saveHold(factory.deploys),
      fields: { parentId: String(current.id) },
      submit: "Create skill",
    });
    sendHtml(
      context.response,
      refused === undefined ? 200 : 400,
      configTab(
        factory,
        context,
        "agents",
        `${savedNotice(context.url, factory)}${problems("Not saved", refused?.errors)}${section({
          title: "Instructions",
          count: sets.length,
          body: rowList(sets),
        })}${section({
          title: "Skills",
          count: skills.length,
          right: dialogButton("new-skill", "New skill"),
          body:
            skills.length === 0
              ? empty(
                  "No skills yet. A skill is a folder of instructions an agent loads when a job calls for it.",
                )
              : rowList(skills),
        })}${newSkill}`,
      ),
    );
  }

  function showSet(context: RouteContext, refused?: Refused): void {
    const name = context.params[0] ?? "";
    const current = shownVersion(factory);
    if (!isInstructionSet(name) || current === undefined) {
      notFound(context, "agent");
      return;
    }
    const { title, does } = SETS[name];
    const config = current.document;
    const saved = instructionSet(config, name);
    const typed = refused?.form;
    const stale = typed !== undefined && refused?.stale === true;
    // A stale form's text and ticks are not put back in the form.
    const kept = stale ? undefined : typed;
    const loaded = kept === undefined ? saved.skills : kept.getAll("skills");
    const ticked = typed?.getAll("skills") ?? [];
    const choices = Object.keys(config.skills)
      .map((skill) => {
        const description = skillDescription(skillFiles(config, skill) ?? {});
        return `<label class="check"><input type="checkbox" name="skills" value="${escapeHtml(skill)}"${loaded.includes(skill) ? " checked" : ""}><span><strong>${escapeHtml(skill)}</strong>${description === undefined ? "" : ` <span class="muted">${escapeHtml(description)}</span>`}</span></label>`;
      })
      .join("");
    sendHtml(
      context.response,
      refused === undefined ? 200 : 400,
      configPage(
        context.shell,
        `${title} instructions`,
        `${pageHead({ title: `${title} instructions` })}${savedNotice(context.url, factory)}${stale ? conflict(current, typed, "the instructions and skills") : ""}${problems("Not saved", refused?.errors)}${shippedPart(name, saved.text)}<form class="form wide" method="post" action="${AGENTS}/${name}"><input type="hidden" name="parentId" value="${escapeHtml(builtFrom(current, kept))}">${editor(
          "instructions",
          "Your instructions",
          kept === undefined ? saved.text : formText(kept, "text"),
          name === "threads"
            ? `${escapeHtml(does)} Written to CLAUDE.md for Claude and AGENTS.md for Codex on each worker. Leave it empty to use the shipped rules alone.`
            : `${escapeHtml(does)} Your text follows the shipped instructions. Leave it empty to use them alone.`,
        )}<fieldset class="sec"><legend>Skills it loads</legend><div class="checks">${
          choices === ""
            ? `<p class="hint">No skills yet. Add one on <a href="${AGENTS}">Agents</a>.</p>`
            : choices
        }</div></fieldset>${input("message", "What changed", {
          value: typed?.get("message") ?? "",
        })}${versionSaveBar(factory, "Save instructions", current, typed)}</form>${
          stale
            ? typedText(
                typed,
                ticked.length === 0
                  ? "You had ticked no skills."
                  : `You had ticked: ${escapeHtml(ticked.join(", "))}.`,
              )
            : ""
        }`,
        crumbs(title),
      ),
    );
  }

  async function saveSet(context: RouteContext): Promise<void> {
    const name = context.params[0] ?? "";
    if (!isInstructionSet(name) || shownVersion(factory) === undefined) {
      notFound(context, "agent");
      return;
    }
    const form = await readForm(context, MAX_TEXT_FORM_BYTES, textTooLarge(`${AGENTS}/${name}`));
    if (form === undefined) return;
    const base = baseOf(factory, form);
    if (base === undefined) {
      showSet(context, { errors: [], form, stale: true });
      return;
    }
    if (Buffer.byteLength(formText(form, "text")) > MAX_SKILL_FILE_BYTES) {
      showSet(context, { errors: [TEXT_TOO_LARGE], form });
      return;
    }
    const errors = saveVersion(factory, context, {
      document: withInstructionSet(base.document, name, {
        text: formText(form, "text"),
        skills: form.getAll("skills"),
      }),
      message:
        form.get("message")?.trim() || `Change the ${SETS[name].title.toLowerCase()} instructions`,
      base,
      form,
      saved: `${AGENTS}/${name}`,
    });
    if (errors !== undefined) showSet(context, { errors, form });
  }

  /**
   * The shown version when it has the skill the route names, else undefined after a 404, or
   * after a redirect to the Agents tab for a page a save led to.
   */
  function withSkill(context: RouteContext): { current: ConfigVersion; name: string } | undefined {
    const name = context.params[0] ?? "";
    const current = shownVersion(factory);
    if (current === undefined || skillFiles(current.document, name) === undefined) {
      // A skill a save created or renamed is gone again once its deploy fails, so the save's
      // notice moves to the Agents tab, which says how the deploy ended.
      const saved = context.url.searchParams.get("saved") ?? "";
      if (context.request.method === "GET" && /^\d{1,9}$/.test(saved)) {
        redirect(context.response, `${AGENTS}?saved=${saved}`);
      } else notFound(context, "skill");
      return undefined;
    }
    return { current, name };
  }

  function showSkill(context: RouteContext, refused?: Refused, refusedFile?: string): void {
    const found = withSkill(context);
    if (found === undefined) return;
    const { current, name } = found;
    const config = current.document;
    const files = skillFiles(config, name) ?? {};
    const file = refusedFile ?? context.url.searchParams.get("file") ?? SKILL_FILE;
    const isNew = !Object.hasOwn(files, file);
    if (isNew && !isSafeRelativePath(file)) {
      notFound(context, "file");
      return;
    }
    const users = loadedBy(config, name);
    const description = skillDescription(files);
    const typed = refused?.form;
    // Only the editor's own form carries the file's text; a refused dialog leaves the editor as saved.
    const sent = typed?.has("text") === true ? typed : undefined;
    const stale = sent !== undefined && refused?.stale === true;
    // A stale form's text is not put back in the editor.
    const editing = stale ? undefined : sent;
    const picker = segmented(
      "File",
      [...Object.keys(files), ...(isNew ? [file] : [])].map((path) => ({
        href: skillHref(name, path),
        label: path === file && isNew ? `${path} (new)` : path,
        current: path === file,
      })),
    );
    const here = `/config/skills/${encodeURIComponent(name)}`;
    const parent = { parentId: String(current.id) };
    const dialogs = [
      dialog({
        id: "add-file",
        title: "Add file",
        body: input("path", "File path", {
          id: "add-file-path",
          placeholder: "examples/good.md",
          hint: "Relative to the skill folder.",
          autofocus: true,
        }),
        action: `${here}/files`,
        submit: "Add file",
      }),
      dialog({
        id: "rename-skill",
        title: `Rename ${name}`,
        body: `${input("name", "New name", {
          id: "rename-skill-name",
          value: typed?.get("name") ?? name,
          autofocus: true,
        })}${versionChoice("rename-skill", current)}`,
        action: `${here}/rename`,
        fields: parent,
        submit: "Rename skill",
        hold: saveHold(factory.deploys),
      }),
      dialog({
        id: "delete-skill",
        title: `Delete ${name}`,
        body: `<p>Delete the skill ${escapeHtml(name)} and its ${count(Object.keys(files).length, "file")}? ${
          users.length === 0
            ? "No instruction set loads it."
            : `${escapeHtml(sentenceList(users))} ${users.length === 1 ? "loads" : "load"} it; deleting it unloads it from ${users.length === 1 ? escapeHtml(users[0] ?? "") : "them"}.`
        }</p>${versionChoice("delete-skill", current)}`,
        action: `${here}/delete`,
        fields: parent,
        submit: "Delete skill",
        danger: true,
        hold: saveHold(factory.deploys),
      }),
    ].join("");
    sendHtml(
      context.response,
      refused === undefined ? 200 : 400,
      configPage(
        context.shell,
        name,
        `${pageHead({
          title: name,
          lede: `${description === undefined ? "" : `${escapeHtml(description)} `}${users.length === 0 ? "No instruction set loads it yet." : `Used by ${escapeHtml(sentenceList(users))}.`}`,
          actions: menu(
            [
              { label: "Rename", dialog: "rename-skill" },
              { label: "Delete skill", dialog: "delete-skill", danger: true },
            ],
            "Skill actions",
          ),
        })}${savedNotice(context.url, factory)}${stale ? conflict(current, sent, `the text of ${file}`) : ""}${problems("Not saved", refused?.errors)}<div class="bar"><div class="files">${picker}</div>${dialogButton("add-file", "Add file")}</div><form class="form wide" method="post" action="${here}"><input type="hidden" name="parentId" value="${escapeHtml(builtFrom(current, editing))}"><input type="hidden" name="file" value="${escapeHtml(file)}">${editor(
          "skill-text",
          file,
          editing === undefined ? (isNew ? "" : (files[file] ?? "")) : formText(editing, "text"),
        )}${input("message", "What changed", {
          value: sent?.get("message") ?? "",
        })}${versionSaveBar(factory, "Save skill", current, sent, !isNew)}</form>${stale ? typedText(sent) : ""}${dialogs}`,
        crumbs(name),
      ),
    );
  }

  async function saveFile(context: RouteContext): Promise<void> {
    const found = withSkill(context);
    if (found === undefined) return;
    const { name } = found;
    const form = await readForm(context, MAX_TEXT_FORM_BYTES, textTooLarge(skillHref(name)));
    if (form === undefined) return;
    const file = form.get("file") ?? SKILL_FILE;
    const base = baseOf(factory, form);
    const files = skillFiles(found.current.document, name) ?? {};
    // A path the page could not show is refused on the SKILL.md page, with the reason.
    const shown = Object.hasOwn(files, file) || isSafeRelativePath(file) ? file : SKILL_FILE;
    if (base === undefined) {
      showSkill(
        context,
        shown === file ? { errors: [], form, stale: true } : { errors: [STALE] },
        shown,
      );
      return;
    }
    const isNew = !Object.hasOwn(files, file);
    const text = formText(form, "text");
    const edited =
      Buffer.byteLength(text) > MAX_SKILL_FILE_BYTES
        ? { errors: [TEXT_TOO_LARGE] }
        : edit(() => withSkillFile(base.document, name, file, text));
    const errors =
      "errors" in edited
        ? edited.errors
        : saveVersion(factory, context, {
            document: edited.config,
            message:
              form.get("message")?.trim() ||
              (isNew ? `Add ${file} to the skill ${name}` : `Change ${file} of the skill ${name}`),
            base,
            form,
            saved: skillHref(name, file),
          });
    // Text sent for a path the page cannot show is not put in another file's editor.
    if (errors !== undefined)
      showSkill(context, shown === file ? { errors, form } : { errors }, shown);
  }

  async function addFile(context: RouteContext): Promise<void> {
    const found = withSkill(context);
    if (found === undefined) return;
    const form = await readForm(context, 4096);
    if (form === undefined) return;
    const path = (form.get("path") ?? "").trim();
    if (!isSafeRelativePath(path)) {
      showSkill(context, {
        errors: [
          `${JSON.stringify(path)} must be a relative path inside the skill folder, such as examples/good.md.`,
        ],
      });
      return;
    }
    // A path the skill's files leave no room for is refused here, before its text is typed.
    const problem = skillPathProblem(found.current.document, found.name, path);
    if (problem !== undefined) {
      showSkill(context, { errors: [problem] });
      return;
    }
    // Nothing is saved yet: the editor opens on the new path, and saving its text creates the file.
    redirect(context.response, skillHref(found.name, path));
  }

  async function createSkill(context: RouteContext): Promise<void> {
    const form = await readForm(context);
    if (form === undefined) return;
    const base = baseOf(factory, form);
    if (base === undefined) {
      list(context, { errors: [STALE], form });
      return;
    }
    const name = (form.get("name") ?? "").trim();
    const edited = edit(() => withNewSkill(base.document, name, form.get("description") ?? ""));
    const errors =
      "errors" in edited
        ? edited.errors
        : saveVersion(factory, context, {
            document: edited.config,
            message: form.get("message")?.trim() || `Add the skill ${name}`,
            base,
            form,
            saved: `/config/skills/${encodeURIComponent(name)}`,
          });
    if (errors !== undefined) list(context, { errors, form });
  }

  async function renameOrDelete(context: RouteContext): Promise<void> {
    const found = withSkill(context);
    if (found === undefined) return;
    const { name } = found;
    const form = await readForm(context);
    if (form === undefined) return;
    const base = baseOf(factory, form);
    if (base === undefined) {
      showSkill(context, { errors: [STALE], form });
      return;
    }
    const renaming = context.params[1] === "rename";
    const to = (form.get("name") ?? "").trim();
    const edited = edit(() =>
      renaming ? withSkillRenamed(base.document, name, to) : withoutSkill(base.document, name),
    );
    const errors =
      "errors" in edited
        ? edited.errors
        : saveVersion(factory, context, {
            document: edited.config,
            message:
              form.get("message")?.trim() ||
              (renaming ? `Rename the skill ${name} to ${to}` : `Delete the skill ${name}`),
            base,
            form,
            saved: renaming ? `/config/skills/${encodeURIComponent(to)}` : AGENTS,
          });
    if (errors !== undefined) showSkill(context, { errors, form });
  }
}
