import { skillDescription } from "../config/agents.js";
import {
  MAX_T3_TITLE,
  projectKey,
  t3ProjectTitle,
  type FactoryConfig,
} from "../config/document.js";
import {
  POLICY_SETTING_NAMES,
  PRESETS,
  PRESET_NAMES,
  resolvePolicy,
  type Policy,
  type PolicySettings,
  type PresetName,
} from "../config/policy.js";
import { SettingValidationError } from "../config/settings.js";
import type { ConfigVersion } from "../config/store.js";
import { auditSavedNotice, auditStatuses, auditsSection } from "./audits.js";
import type { Task } from "../factory/tasks.js";
import { ACTIVE_STAGES, notice, read, type FactoryPages } from "./factory.js";
import {
  callout,
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  fold,
  gridRowList,
  icon,
  input,
  lookup,
  menu,
  noticeLine,
  postButton,
  section,
  selectControl,
  sentenceList,
  setting,
  statusText,
  type Crumb,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";
import {
  AT_ONCE,
  baseFields,
  isFresh,
  mixedSaveBar,
  saveConfig,
  savedNotice,
  shownVersion,
  type SavedChange,
} from "./config-page.js";
import { SUGGEST_SCRIPT_TAG } from "./suggest.js";
import { UNCHANGED_SCRIPT_TAG } from "./unchanged.js";
import { saveHold } from "./versions.js";
import { plural } from "../factory/numbers.js";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type SettingName = (typeof POLICY_SETTING_NAMES)[number];

/** How each policy setting reads on the form, in the order the form shows them. */
const SETTINGS: { name: SettingName; label: string; help: string }[] = [
  {
    name: "autoMerge",
    label: "Merge on its own",
    help: "Once every other condition holds.",
  },
  {
    name: "requireReview",
    label: "Require a review",
    help: "On the exact head commit.",
  },
  {
    name: "ownerApprovesEveryMerge",
    label: "You approve every merge",
    help: "",
  },
  {
    name: "escalationPaths",
    label: "Paths that need you",
    help: "One glob per line.",
  },
  {
    name: "escalateDeployRequirements",
    label: "Deploy requirements need you",
    help: "A PR whose Deploy requirements section lists an item, or is missing, waits for you.",
  },
  {
    name: "requiredChecks",
    label: "Checks that must pass",
    help: "On top of every check that ran. One name per line.",
  },
  {
    name: "allowNoChecks",
    label: "Allow merging with no checks",
    help: "Otherwise a PR with no checks waits for you.",
  },
  {
    name: "autoRevert",
    label: "Revert a merge whose checks fail",
    help: "Merges a revert PR and reopens the issue.",
  },
  {
    name: "maxReviewRounds",
    label: "Review rounds before the lead steps in",
    help: "",
  },
];

const LIST_SETTINGS = new Set<SettingName>(["escalationPaths", "requiredChecks"]);
const NUMBER_SETTINGS = new Set<SettingName>(["maxReviewRounds"]);

/** Why the projects shown may not be the ones the factory works on. */
type Pending =
  { kind: "undeployed"; html: string } | { kind: "newer"; id: number; base: number; what: string };

/** What each preset does, as the form describes it. */
const PRESET_TEXT: Record<PresetName, string> = {
  strict: "Every merge waits for you, after checks and a review.",
  standard:
    "Merges on green checks and a review. Workflow changes and declared deploy requirements wait for you.",
  yolo: "Merges on green checks and a review, without you, whatever the PR changes or declares.",
};

/** The presets in the order the form offers them, each with what it does. */
const PRESET_CHOICES: readonly (readonly [PresetName, string])[] = PRESET_NAMES.map(
  (name) => [name, PRESET_TEXT[name]] as const,
);

const ADD_DIALOG = "add-project";

/**
 * The change each save on this page makes, by the `change` its redirect carries. It is not a
 * `notice`, which a live refresh drops, since the notice follows the deploy until it ends.
 */
const CHANGES: Record<string, SavedChange> = {
  added: {
    title: "Project added",
    effect: "intake reads the repo's issues on its next poll",
  },
  saved: { title: "Policy saved", effect: "it applies to the next merge decision" },
  edited: {
    title: "Project saved",
    effect: "the next merge decision and the project's next threads use it",
  },
  skills: { title: "Skills saved", effect: "the project's next factory threads load them" },
  title: {
    title: "T3 title saved",
    effect: "workers that clone the project from then on register it under this title",
  },
  removed: { title: "Project removed", effect: "no new work starts on the repo" },
};

/** The Projects page: the repos the factory works on, and each one's merge policy. */
export function projectsRoutes(factory: FactoryPages): Route[] {
  return [
    { method: "GET", path: /^\/projects$/, handle: (context) => listPage(context) },
    {
      method: "GET",
      path: /^\/projects\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/,
      handle: (context) => editPage(context),
    },
    { method: "POST", path: /^\/projects\/save$/, handle: (context) => save(context) },
    { method: "POST", path: /^\/projects\/remove$/, handle: (context) => remove(context) },
  ];

  function current(): ConfigVersion | undefined {
    return shownVersion(factory);
  }

  /** What a dialog's form was built from: the version, and the newest saved setting change. */
  function stamp(parentId: number | undefined): { parentId: string; settingsId: string } {
    return {
      parentId: String(parentId ?? ""),
      settingsId: String(factory.store.settings.stamp()),
    };
  }

  async function listPage(context: RouteContext, problem?: Problem): Promise<void> {
    const { url, store } = context;
    const version = store.read("config", () => current());
    if (!version.ok) {
      projectsPage(context, 200, store.banner);
      return;
    }
    const config = version.value?.document;
    const projects = Object.entries(config?.projects ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const active = store.read("tasks", () =>
      factory.tasks.list().filter((task) => ACTIVE_STAGES.includes(task.stage)),
    );
    const change = lookup(CHANGES, url.searchParams.get("change"));
    const parentId = version.value?.id;
    const paused = store.read("paused projects", () => factory.pipeline.pausedProjects());
    const dialogs: string[] = [];
    const rows = projects.map(([repo, project], index) => {
      const mine = active.ok
        ? active.value.filter((task) => task.repo.toLowerCase() === repo.toLowerCase())
        : undefined;
      const removeId = `remove-${String(index)}`;
      dialogs.push(removeDialog(removeId, repo, stamp(parentId), mine));
      return {
        cells: [
          `<a class="title" href="${escapeHtml(projectPath(repo))}">${escapeHtml(repo)}</a>${
            paused.ok && paused.value.includes(repo) ? ` ${statusText("you", "Paused")}` : ""
          }`,
          `<span class="chip">${escapeHtml(project.policy.preset)}</span>`,
          escapeHtml(summary(resolvePolicy(project.policy))),
          mine === undefined ? "" : String(mine.length),
          `${githubButton(repo)}${menu(
            [{ label: "Remove project", dialog: removeId, danger: true }],
            `More actions for ${repo}`,
          )}`,
        ],
      };
    });
    const repos = await suggestions(projects.map(([repo]) => repo));
    const add = dialog({
      id: ADD_DIALOG,
      title: "Add project",
      body: `${input("repo", "Repo", {
        value: problem?.repo ?? "",
        placeholder: "owner/name",
        autocomplete: "off",
        autofocus: true,
        ...(repos.length === 0 ? {} : { list: "repos" }),
        hint: "This host's gh account needs merge access.",
      })}${
        repos.length === 0
          ? ""
          : `<datalist id="repos">${repos.map((repo) => `<option value="${escapeHtml(repo)}"></option>`).join("")}</datalist>${SUGGEST_SCRIPT_TAG}`
      }${policyControls(problem?.policy ?? { preset: "standard", overrides: {} })}<span class="hint">${escapeHtml(AT_ONCE)}</span>`,
      action: "/projects/save",
      fields: {
        mode: "add",
        parentId: String(parentId ?? ""),
        settingsId: String(factory.store.settings.stamp()),
      },
      submit: "Add project",
    });
    const waiting = pending();
    const body = `${notice(url)}${savedNotice(url, factory, change)}${notSaved(problem?.errors ?? [])}${
      waiting === undefined
        ? ""
        : waiting.kind === "undeployed"
          ? waiting.html
          : noticeLine(
              "info",
              `Version ${String(waiting.id)} ${waiting.what}. Changes here build on version ${String(waiting.base)}, the deployed one.`,
              `<a href="/settings/versions/${String(waiting.id)}">Open version ${String(waiting.id)}</a>`,
            )
    }${
      rows.length === 0
        ? empty("No project yet. Add a repo, and the factory starts reading its issues.")
        : `<div class="projects">${gridRowList(
            [
              { label: "Repo", className: "c-repo" },
              { label: "Preset", className: "c-preset" },
              { label: "Merges on its own", className: "c-rule" },
              { label: "Active", right: true, className: "c-active" },
              {
                label: "Actions",
                labelHtml: '<span class="sr-only">Actions</span>',
                className: "c-acts",
              },
            ],
            rows,
            "200px 104px minmax(0, 1fr) 56px 88px",
          )}</div>`
    }${add}${dialogs.join("")}`;
    projectsPage(
      context,
      problem === undefined ? 200 : 400,
      body,
      dialogButton(ADD_DIALOG, "Add project", { variant: "primary" }),
    );
  }

  function editPage(context: RouteContext, problem?: Problem): Promise<void> {
    renderEdit(context, problem);
    return Promise.resolve();
  }

  function renderEdit(context: RouteContext, problem?: Problem): void {
    const { params, store, url } = context;
    const repo = problem?.repo ?? params[0] ?? "";
    const version = store.read("config", () => current());
    if (!version.ok) {
      projectsPage(context, 200, store.banner);
      return;
    }
    const project = version.value?.document.projects[repo];
    if (project === undefined) {
      context.notFound("No such project", `${escapeHtml(repo)} is not a factory project.`, {
        section: "/projects",
        crumbs: [["Projects", "/projects"], ["Not found"]],
      });
      return;
    }
    const active = store.read("tasks", () =>
      factory.tasks
        .list()
        .filter(
          (task) =>
            task.repo.toLowerCase() === repo.toLowerCase() && ACTIVE_STAGES.includes(task.stage),
        ),
    );
    const base = version.value;
    if (base === undefined) return;
    const parentId = base.id;
    const removeId = "remove-project";
    const waiting = pending();
    const paused = store.read("paused projects", () =>
      factory.pipeline.pausedProjects().includes(repo),
    );
    const pause = pauseProject(repo, paused.ok ? paused.value : undefined);
    const facts = [
      ...(paused.ok && paused.value ? [statusText("you", "Paused")] : []),
      ...(active.ok ? [escapeHtml(plural(active.value.length, "active task"))] : []),
      ...(waiting?.kind === "newer"
        ? [
            `changes build on v${String(waiting.base)}; v${String(waiting.id)} ${waiting.what} (<a href="/settings/versions/${String(waiting.id)}">open</a>)`,
          ]
        : []),
    ];
    const lede =
      facts.length === 0
        ? undefined
        : `<span class="facts">${facts.map((fact) => `<span>${fact}</span>`).join("")}</span>`;
    const shown = problem?.edit ?? editState(project);
    const audits = auditsSection(repo, project, auditStatuses(factory, repo, store));
    const custom = Object.keys(shown.policy.overrides).length;
    const form = `<form class="form wide" method="post" action="/projects/save">
<input type="hidden" name="mode" value="edit">
${baseFields(factory, base)}
<input type="hidden" name="repo" value="${escapeHtml(repo)}">
${section({
  title: "Merge policy",
  ...(custom === 0 ? {} : { right: `<span class="r">${plural(custom, "custom rule")}</span>` }),
  body: policyControls(shown.policy, true),
})}${section({
      title: "Skills",
      right: `<span class="r">loaded only by threads for ${escapeHtml(repo)}</span>`,
      body: skillControls(base.document, shown.skills),
    })}${section({
      title: "T3",
      body: titleControls(repo, shown.t3Title),
    })}${audits.section}${section({
      title: "Remove project",
      body: `<div class="row"><div class="main"><span class="subline">Stops new work on the repo. The repo itself is not changed.</span></div><div class="aside">${dialogButton(removeId, "Remove project", { variant: "danger" })}</div></div>`,
    })}${mixedSaveBar(base, problem?.form, "The policy and T3 title apply at once. A change to the skills saves a version.")}</form>`;
    const body = `${store.banner}${notice(url)}${auditSavedNotice(url, factory)}${notSaved(problem?.errors ?? [])}${waiting?.kind === "undeployed" ? waiting.html : ""}${form}${audits.forms}${pause.dialog}${removeDialog(removeId, repo, stamp(parentId), active.ok ? active.value : undefined)}${UNCHANGED_SCRIPT_TAG}`;
    const crumbs: Crumb[] = [["Projects", "/projects"], [repo]];
    context.render(repo, body, {
      status: problem === undefined ? 200 : 400,
      ...(lede === undefined ? {} : { lede }),
      actions: `${pause.button}${githubButton(repo, "GitHub")}`,
      section: "/projects",
      crumbs,
    });
  }

  async function save(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    if (form.get("mode") === "edit") {
      await saveEdit(context, form);
      return;
    }
    let repo = (form.get("repo") ?? "").trim();
    const parsed = parsePolicy(form);
    const back = (errors: string[]): Promise<void> =>
      listPage(context, {
        repo,
        policy: parsed.policy,
        errors,
      });
    let base = current();
    const stale = (): Promise<void> =>
      back(["The config changed since the page was loaded. Check the projects and save again."]);
    if (base === undefined) return back(["There is no config version to build on yet."]);
    // Staleness first, so correcting another error cannot carry an old policy onto a newer version.
    if (!isFresh(factory, base, form)) return stale();
    if (parsed.errors.length > 0) return back(parsed.errors);
    if (!REPO.test(repo)) return back([`Name the repo as owner/name, such as you/your-repo.`]);
    if (factory.github !== undefined) {
      // GitHub's own spelling, so the same repo cannot be added twice under different casing.
      try {
        repo = await factory.github.canonicalName(repo);
      } catch {
        return back([
          `Hephaestus cannot read ${repo} with gh. Check the name, and that the gh account on this host can read it.`,
        ]);
      }
      // The lookup awaited; the config it checked must still be the one the change builds on,
      // and the change builds on the settings as they are now, so it undoes none saved meanwhile.
      const now = current();
      if (now === undefined || !isFresh(factory, now, form)) return stale();
      base = now;
    }
    {
      // A repo added before keeps the spelling its tasks and issues were recorded under, so its
      // cap and issue records stay one.
      const known = [
        ...factory.tasks.list().map((task) => task.repo),
        ...factory.intake.issues().map((issue) => issue.repo),
      ].find((name) => name.toLowerCase() === repo.toLowerCase());
      if (known !== undefined) repo = known;
    }
    const document = structuredClone(base.document);
    const existing = Object.keys(document.projects).find(
      (name) => name.toLowerCase() === repo.toLowerCase(),
    );
    if (existing !== undefined) {
      return back([`${existing} is already a factory project. Edit it from the list instead.`]);
    }
    // A project removed before may keep skills in its version; it takes them back under the
    // version's spelling, so adding it changes only the projects setting.
    const versioned = factory.store.get(base.id).document.projects;
    repo = projectKey(versioned, repo) ?? repo;
    const skills = versioned[repo]?.skills;
    document.projects[repo] = {
      policy: parsed.policy,
      ...(skills === undefined ? {} : { skills }),
    };
    await publish(context, form, document, base, `Add the project ${repo}`, "added", back);
  }

  /** Saves the project page's one form: its policy, skills, and T3 title. */
  async function saveEdit(context: RouteContext, form: URLSearchParams): Promise<void> {
    const repo = form.get("repo") ?? "";
    const parsed = parsePolicy(form);
    const typed = typedEdit(form, parsed.policy);
    const back = (
      errors: string[],
      edit: EditState = typed,
      // null for a form that comes back as the project is in force, not as it was sent.
      sent: URLSearchParams | null = form,
    ): Promise<void> =>
      editPage(context, {
        repo,
        policy: edit.policy,
        edit,
        errors,
        ...(sent === null ? {} : { form: sent }),
      });
    const base = current();
    const project = base?.document.projects[repo];
    if (base === undefined || project === undefined) {
      redirect(context.response, "/projects");
      return;
    }
    if (!isFresh(factory, base, form)) {
      // Staleness first, and the form comes back as the project is in force, so a second submit
      // cannot undo a change made meanwhile.
      await back(
        [
          "The config changed since the page was loaded. The form now shows the project as it is in force; make your change again.",
        ],
        editState(project),
        null,
      );
      return;
    }
    if (parsed.errors.length > 0) {
      await back(parsed.errors);
      return;
    }
    const parts = changedParts(editState(project), typed);
    const [only] = parts;
    if (only === undefined) {
      await back([`Nothing to save: the form matches version ${String(base.id)}.`]);
      return;
    }
    const document = structuredClone(base.document);
    const next = { ...project, policy: typed.policy };
    // An empty field leaves the project as a config without it has it.
    if (typed.skills.length === 0) delete next.skills;
    else next.skills = typed.skills;
    if (typed.t3Title === "") delete next.t3Title;
    else next.t3Title = typed.t3Title;
    document.projects[repo] = next;
    const message =
      parts.length > 1
        ? `Change the ${sentenceList(parts.map((part) => PARTS[part].noun))} of ${repo}`
        : `Change the ${PARTS[only].noun} of ${repo}`;
    await publish(
      context,
      form,
      document,
      base,
      message,
      parts.length > 1 ? "edited" : PARTS[only].change,
      (problems) => back(problems),
    );
  }

  async function remove(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const repo = form.get("repo") ?? "";
    const base = current();
    const back = (errors: string[]): Promise<void> =>
      editPage(context, {
        repo,
        policy: base?.document.projects[repo]?.policy ?? { preset: "standard", overrides: {} },
        errors,
      });
    if (base?.document.projects[repo] === undefined) {
      redirect(context.response, "/projects");
      return;
    }
    if (!isFresh(factory, base, form)) {
      await back([
        "The config changed since the page was loaded. Check the project and try again.",
      ]);
      return;
    }
    // Only the projects setting changes: the project's skills stay in the version, so removal
    // saves no version and a running deploy does not hold it.
    try {
      factory.store.settings.save({
        key: "projects",
        value: Object.fromEntries(
          Object.entries(base.document.projects).filter(([name]) => name !== repo),
        ),
        author: "dashboard",
      });
    } catch (error) {
      if (error instanceof SettingValidationError) {
        await back(error.problems);
        return;
      }
      throw error;
    }
    redirect(context.response, "/projects?change=removed&applied=1");
  }

  /**
   * Saves a project form's config: the projects setting at once, and a change to a project's skills as a
   * version, which Deploy now deploys.
   */
  async function publish(
    context: RouteContext,
    form: URLSearchParams,
    document: FactoryConfig,
    base: ConfigVersion,
    message: string,
    change: keyof typeof CHANGES,
    back: (errors: string[]) => Promise<void>,
  ): Promise<void> {
    const errors = saveConfig(factory, context, {
      document,
      message,
      base,
      form,
      saved: `/projects?change=${change}`,
    });
    if (errors !== undefined) await back(errors);
  }

  /**
   * Why the projects shown may not be the ones the factory works on: no version is deployed yet,
   * which the page says in a callout, or a version newer than the one edits build on waits, which
   * the list says in a line and a project's page in its facts. A deploy under way says nothing
   * here, since the page already shows the version it deploys and the sidebar shows how it ends.
   */
  function pending(): Pending | undefined {
    if (saveHold(factory.deploys) !== undefined) return undefined;
    const latest = read("versions", () => factory.store.latest());
    const base = read("config", () => current());
    if (!latest.ok || !base.ok || latest.value === undefined) return undefined;
    if (base.value !== undefined && base.value.state !== "deployed") {
      const id = String(base.value.id);
      return {
        kind: "undeployed",
        html: callout(
          "err",
          "Not deployed yet",
          `Version ${id} is ${base.value.state}, and no version is deployed, so the factory works on none of these projects yet. Name the config repo at the top of <a href="/settings">Settings</a>, then deploy <a href="/settings/versions/${id}">version ${id}</a> from its Versions tab.`,
        ),
      };
    }
    const { id, state } = latest.value;
    if ((state !== "draft" && state !== "approved") || base.value === undefined) return undefined;
    if (id === base.value.id) return undefined;
    return {
      kind: "newer",
      id,
      base: base.value.id,
      what: state === "draft" ? "is a draft" : "is approved but not deployed",
    };
  }

  /** Repos the gh account can see, for the repo field's suggestions; none when gh cannot be read. */
  async function suggestions(taken: string[]): Promise<string[]> {
    if (factory.github === undefined) return [];
    try {
      return (await factory.github.repos()).filter((repo) => !taken.includes(repo));
    } catch {
      return [];
    }
  }
}

/** A task whose merge may still need validating or reverting under its project's policy. */
function mergeInFlight(task: Task): boolean {
  return (
    task.stage === "Merging" ||
    task.stage === "Validating" ||
    task.stage === "Reverting" ||
    task.reverting
  );
}

interface Problem {
  repo: string;
  policy: Policy;
  /** What the project page's form held, when it was refused. */
  edit?: EditState;
  /** The project page's refused form, so its save bar keeps the deploy choice. */
  form?: URLSearchParams;
  errors: string[];
}

/** What the project page's one form edits. */
interface EditState {
  policy: Policy;
  skills: string[];
  t3Title: string;
}

type Part = "policy" | "skills" | "title";

/** How a save names each part of the form it changed, and the notice it leads to. */
const PARTS: Record<Part, { noun: string; change: keyof typeof CHANGES }> = {
  policy: { noun: "policy", change: "saved" },
  skills: { noun: "skills", change: "skills" },
  title: { noun: "T3 title", change: "title" },
};

function editState(project: FactoryConfig["projects"][string]): EditState {
  return {
    policy: project.policy,
    skills: project.skills ?? [],
    t3Title: project.t3Title ?? "",
  };
}

function typedEdit(form: URLSearchParams, policy: Policy): EditState {
  return {
    policy,
    skills: [...new Set(form.getAll("skills"))],
    t3Title: (form.get("t3Title") ?? "").trim(),
  };
}

/** The parts of the form whose values differ from the project in force. */
function changedParts(was: EditState, now: EditState): Part[] {
  const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((item) => b.includes(item));
  const samePolicy =
    was.policy.preset === now.policy.preset &&
    POLICY_SETTING_NAMES.every(
      (name) =>
        JSON.stringify(was.policy.overrides[name]) === JSON.stringify(now.policy.overrides[name]),
    );
  const changed: Record<Part, boolean> = {
    policy: !samePolicy,
    skills: !sameSet(was.skills, now.skills),
    title: was.t3Title !== now.t3Title,
  };
  return (Object.keys(changed) as Part[]).filter((part) => changed[part]);
}

const PAUSE_PROJECT_DIALOG = "pause-project";

/**
 * The project's own Pause or Resume, apart from the factory's. Pause asks first in a dialog,
 * which sits outside the page's save form. Undefined `paused` turns the control off.
 */
function pauseProject(
  repo: string,
  paused: boolean | undefined,
): { button: string; dialog: string } {
  const back = projectPath(repo);
  if (paused === undefined) {
    return { button: '<button type="button" disabled>Pause project</button>', dialog: "" };
  }
  if (paused) {
    return {
      button: postButton("/factory/project/resume", "Resume project", { fields: { repo, back } }),
      dialog: "",
    };
  }
  return {
    button: dialogButton(PAUSE_PROJECT_DIALOG, "Pause project"),
    dialog: dialog({
      id: PAUSE_PROJECT_DIALOG,
      title: "Pause project",
      body: `<p>No thread starts or resumes for <strong>${escapeHtml(repo)}</strong> until you resume it. Running threads finish, and other projects keep running.</p>`,
      action: "/factory/project/pause",
      fields: { repo, back },
      submit: "Pause project",
    }),
  };
}

/** A link to the repo on GitHub as a button: an icon alone on the list, with `label` on the project page. */
function githubButton(repo: string, label?: string): string {
  const href = escapeHtml(`https://github.com/${repo}`);
  return label === undefined
    ? `<a class="btn icon-btn" href="${href}" target="_blank" rel="noopener noreferrer" title="Open on GitHub" aria-label="Open ${escapeHtml(repo)} on GitHub (opens in a new tab)">${icon("ext")}</a>`
    : `<a class="btn" href="${href}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}${icon("ext")}<span class="sr-only"> (opens in a new tab)</span></a>`;
}

function projectsPage(context: RouteContext, status: number, body: string, actions?: string): void {
  context.render("Projects", body, {
    status,
    section: "/projects",
    ...(actions === undefined ? {} : { actions }),
  });
}

/** The edit page of a project. A repo name holds only characters a path can carry as they are. */
function projectPath(repo: string): string {
  return `/projects/${repo}`;
}

/** Why the server refused a form, above the page it came from. */
function notSaved(errors: readonly string[]): string {
  return errors.length === 0
    ? ""
    : callout("err", "Not saved", errors.map((error) => escapeHtml(error)).join("<br>"));
}

/**
 * The dialog that removes a project. It says what happens to the tasks in
 * `active`, or leaves that out when the tasks could not be read.
 */
function removeDialog(
  id: string,
  repo: string,
  built: { parentId: string; settingsId: string },
  active: readonly Task[] | undefined,
): string {
  const working = active?.length ?? 0;
  const inFlight = active?.filter(mergeInFlight).length ?? 0;
  const tasks = `${working === 0 ? "" : ` ${String(working)} active ${working === 1 ? "task waits" : "tasks wait"} until you add the repo again or abandon ${working === 1 ? "it" : "them"}.`}${inFlight === 0 ? "" : ` ${String(inFlight)} ${inFlight === 1 ? "task is" : "tasks are"} merging, validating, or reverting a merge; ${inFlight === 1 ? "it finishes" : "they finish"} under the policy ${inFlight === 1 ? "it" : "they"} started with.`}`;
  return dialog({
    id,
    title: "Remove project",
    body: `<p>Remove <strong>${escapeHtml(repo)}</strong> from the factory?</p><p class="muted">The factory stops reading the repo's issues and starts no new work on it.${tasks} The repo itself is not changed.</p>`,
    action: "/projects/remove",
    fields: { repo, ...built },
    submit: "Remove project",
    danger: true,
  });
}

/**
 * The skills a project's factory threads load. A skill every factory thread loads is named
 * rather than offered, unless the project loads it too, so saving keeps it.
 */
function skillControls(config: FactoryConfig, loaded: readonly string[]): string {
  const every = config.factory.threadSkills;
  const names = Object.keys(config.skills)
    .filter((name) => !every.includes(name) || loaded.includes(name))
    .sort((a, b) => a.localeCompare(b));
  const choices = names
    .map((name) => {
      const description = skillDescription(config.skills[name] ?? {});
      return `<label class="check"><input type="checkbox" name="skills" value="${escapeHtml(name)}"${loaded.includes(name) ? " checked" : ""}><strong>${escapeHtml(name)}</strong><span class="muted">${description === undefined ? "" : escapeHtml(description)}</span></label>`;
    })
    .join("");
  const shared =
    every.length === 0
      ? ""
      : `<p class="note">Every thread already loads ${escapeHtml(every.join(", "))}.</p>`;
  if (names.length === 0) {
    return `<p class="note">No other skills yet. Add one on <a href="/settings/agents">Agents</a>.</p>${shared}`;
  }
  return `<fieldset class="checks skill-checks"><legend class="sr-only">Skills</legend>${choices}</fieldset>${shared}`;
}

/** The project's factory clone's name in T3; blank leaves the default. */
function titleControls(repo: string, title: string): string {
  const fallback = t3ProjectTitle(repo, undefined);
  return setting(
    "t3Title",
    "Title in T3",
    `The name a worker's T3 lists the clone under. Blank uses ${escapeHtml(fallback)}. A worker that already has the clone keeps its title.`,
    `<input type="text" id="t3Title" name="t3Title" class="w-240" value="${escapeHtml(title)}" placeholder="${escapeHtml(fallback)}" maxlength="${String(MAX_T3_TITLE)}" autocomplete="off">`,
  );
}

/** The settings that let a PR merge without the owner, in a few words. */
function summary(settings: PolicySettings): string {
  if (!settings.autoMerge || settings.ownerApprovesEveryMerge)
    return "nothing; every merge waits for you";
  const parts = [
    settings.requireReview ? "reviewed PRs with passing checks" : "PRs with passing checks",
  ];
  if (settings.escalationPaths.length > 0)
    parts.push(`except ${settings.escalationPaths.join(", ")}`);
  if (settings.escalateDeployRequirements) parts.push("that declare no deploy requirements");
  return parts.join(", ");
}

function presetValue(preset: PresetName, name: SettingName): string {
  const value = PRESETS[preset][name];
  if (typeof value === "boolean") return value ? "on" : "off";
  if (Array.isArray(value)) return value.length === 0 ? "none" : value.join(", ");
  return String(value);
}

/**
 * The preset choices, and each rule the preset sets under a fold, open when a rule differs.
 * `inSection` hides the legend where a section heading already names the form.
 */
function policyControls(policy: Policy, inSection = false): string {
  const choices = PRESET_CHOICES.map(
    ([name, text]) =>
      `<label class="choice"><input type="radio" name="preset" value="${name}"${name === policy.preset ? " checked" : ""}><strong>${name}</strong><span class="hint">${escapeHtml(text)}</span></label>`,
  ).join("");
  const changed = Object.keys(policy.overrides).length;
  return `<fieldset><legend${inSection ? ' class="sr-only"' : ""}>Policy preset</legend><div class="choices">${choices}</div></fieldset>${fold(
    "Rules",
    SETTINGS.map((entry) => ruleRow(entry, policy)).join(""),
    changed > 0,
    "rules",
  )}`;
}

/**
 * One rule: its control offers the preset, naming the value the saved preset gives, and a rule
 * that differs from the preset carries a custom chip and the preset value in its hint.
 */
function ruleRow(entry: (typeof SETTINGS)[number], policy: Policy): string {
  const { name } = entry;
  const override = policy.overrides[name];
  const custom = override !== undefined;
  const id = `s-${name}`;
  const preset = presetValue(policy.preset, name);
  const list = LIST_SETTINGS.has(name);
  // A list's select cannot hold its value, so its hint always gives it.
  const hint = [entry.help, custom || list ? `Preset: ${preset}.` : ""]
    .filter((part) => part !== "")
    .join(" ");
  const row = (labelFor: string, control: string, below = ""): string =>
    `<div class="setting"><div><label for="${labelFor}">${escapeHtml(entry.label)}</label>${custom ? ' <span class="chip">custom</span>' : ""}${hint === "" ? "" : `<span class="hint">${escapeHtml(hint)}</span>`}${below}</div>${control}</div>`;
  if (list) {
    const shown = Array.isArray(override) ? override.join("\n") : "";
    // The list sits under the hint because no script is there to show it only for a custom list.
    return row(
      `${id}-mode`,
      selectControl(
        `${name}.mode`,
        [
          ["preset", "Preset"],
          ["custom", "Custom list"],
        ],
        custom ? "custom" : "preset",
        { id: `${id}-mode` },
      ),
      `<textarea id="${id}" name="${name}" rows="2" aria-label="${escapeHtml(entry.label)}: custom list, one per line">${escapeHtml(shown)}</textarea><input type="hidden" name="${name}.shown" value="${escapeHtml(shown)}">`,
    );
  }
  if (NUMBER_SETTINGS.has(name)) {
    return row(
      id,
      `<input type="number" id="${id}" name="${name}" class="w-136" min="0" step="1" value="${custom ? escapeHtml(String(override)) : ""}" placeholder="Preset (${escapeHtml(preset)})">`,
    );
  }
  return row(
    id,
    selectControl(
      name,
      [
        ["", `Preset (${preset})`],
        ["on", "On"],
        ["off", "Off"],
      ],
      override === undefined ? "" : override === true ? "on" : "off",
      { id },
    ),
  );
}

/** Reads the form's preset and overrides; a setting left on its preset is not an override. */
export function parsePolicy(form: URLSearchParams): { policy: Policy; errors: string[] } {
  const errors: string[] = [];
  const presetText = form.get("preset") ?? "standard";
  const preset = (PRESET_NAMES as readonly string[]).includes(presetText)
    ? (presetText as PresetName)
    : "standard";
  if (preset !== presetText) errors.push(`${presetText} is not a preset.`);
  const overrides: Partial<PolicySettings> = {};
  for (const { name, label } of SETTINGS) {
    if (LIST_SETTINGS.has(name)) {
      const text = form.get(name) ?? "";
      const items = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      // The selector decides. A list edited while the selector says preset is ambiguous, so the
      // owner is asked instead of either the edit or the selector being dropped.
      if (form.get(`${name}.mode`) !== "custom") {
        const shown = (form.get(`${name}.shown`) ?? "").replace(/\r\n/g, "\n").trim();
        if (text.replace(/\r\n/g, "\n").trim() !== shown) {
          // Nothing is saved; the form comes back with the typed list, so a resubmit keeps it.
          (overrides as Record<string, unknown>)[name] = items;
          errors.push(
            `${label}: you changed the list but left it on the preset. The form now uses your list; save again to keep it, or choose the preset.`,
          );
        }
        continue;
      }
      (overrides as Record<string, unknown>)[name] = items;
    } else if (NUMBER_SETTINGS.has(name)) {
      const text = (form.get(name) ?? "").trim();
      if (text === "") continue;
      const value = Number(text);
      if (!Number.isSafeInteger(value) || value < 0 || value > 1000) {
        errors.push(`${label}: give a whole number from 0 to 1000.`);
        continue;
      }
      (overrides as Record<string, unknown>)[name] = value;
    } else {
      const text = form.get(name) ?? "";
      if (text === "on" || text === "off") {
        (overrides as Record<string, unknown>)[name] = text === "on";
      } else if (text !== "") {
        errors.push(`${label}: choose the preset, on, or off.`);
      }
    }
  }
  return { policy: { preset, overrides }, errors };
}
