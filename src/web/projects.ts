import { skillDescription } from "../config/agents.js";
import {
  ConfigValidationError,
  MAX_T3_TITLE,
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
import type { ConfigVersion } from "../config/store.js";
import {
  DEFAULT_SURVEY,
  MAX_SURVEY_ISSUES,
  surveySettings,
  type SurveySettings,
} from "../config/survey.js";
import type { SurveyStatus } from "../factory/survey.js";
import { hostTimeZone } from "../factory/reports.js";
import { parseCron } from "./schedule-time.js";
import type { Task } from "../factory/tasks.js";
import { ACTIVE_STAGES, read, type FactoryPages, type Read } from "./factory.js";
import {
  callout,
  checkbox,
  dialog,
  dialogButton,
  empty,
  escapeHtml,
  externalLink,
  fold,
  input,
  lookup,
  menu,
  rowList,
  section,
  selectControl,
  setting,
  statusText,
  when,
  type Crumb,
} from "./html.js";
import { redirect, type Route, type RouteContext } from "./http.js";
import { configSaveBar, savedNotice, shownVersion, type SavedChange } from "./config-page.js";
import { publishVersion, saveHold } from "./versions.js";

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
  skills: { title: "Skills saved", effect: "the project's next factory threads load them" },
  title: {
    title: "T3 title saved",
    effect: "workers that clone the project from then on register it under this title",
  },
  survey: {
    title: "Design survey saved",
    effect: "its schedule applies within a minute",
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
    { method: "POST", path: /^\/projects\/skills$/, handle: (context) => saveSkills(context) },
    { method: "POST", path: /^\/projects\/title$/, handle: (context) => saveTitle(context) },
    { method: "POST", path: /^\/projects\/survey$/, handle: (context) => saveSurvey(context) },
    { method: "POST", path: /^\/projects\/remove$/, handle: (context) => remove(context) },
  ];

  function current(): ConfigVersion | undefined {
    return shownVersion(factory);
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
    const dialogs: string[] = [];
    const rows = projects.map(([repo, project], index) => {
      const mine = active.ok
        ? active.value.filter((task) => task.repo.toLowerCase() === repo.toLowerCase())
        : undefined;
      const changed = Object.keys(project.policy.overrides).length;
      const removeId = `remove-${String(index)}`;
      dialogs.push(removeDialog(removeId, repo, parentId, mine, saveHold(factory.deploys)));
      return {
        title: repo,
        href: projectPath(repo),
        sub: `Merges on its own: ${escapeHtml(summary(resolvePolicy(project.policy)))}`,
        aside: `${mine === undefined ? "" : `<span class="muted">${String(mine.length)} active</span>`}${statusText(
          project.policy.preset === "strict"
            ? "you"
            : project.policy.preset === "yolo"
              ? "off"
              : "run",
          `${project.policy.preset}${changed === 0 ? "" : ` +${String(changed)}`}`,
        )}${externalLink(`https://github.com/${repo}`, "GitHub")}${menu(
          [{ label: "Remove project", dialog: removeId, danger: true }],
          `More actions for ${repo}`,
        )}`,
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
          : `<datalist id="repos">${repos.map((repo) => `<option value="${escapeHtml(repo)}"></option>`).join("")}</datalist>`
      }${policyControls(problem?.policy ?? { preset: "standard", overrides: {} })}${deployChoice(problem?.deploy)}<span class="hint">${escapeHtml(savingHint(parentId))}</span>`,
      action: "/projects/save",
      fields: { mode: "add", parentId: String(parentId ?? "") },
      submit: "Add project",
      hold: saveHold(factory.deploys),
    });
    const body = `${savedNotice(url, factory, change)}${notSaved(problem?.errors ?? [])}${pending()}${
      rows.length === 0
        ? empty("No project yet. Add a repo, and the factory starts reading its issues.")
        : rowList(rows)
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
    const { params, store } = context;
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
    const parentId = version.value?.id;
    const removeId = "remove-project";
    const lede = `${active.ok ? `${plural(active.value.length, "active task")}<span aria-hidden="true"> &middot; </span>` : ""}${externalLink(`https://github.com/${repo}`, "Open on GitHub")}`;
    const body = `${notSaved(problem?.errors ?? [])}${pending()}${section({
      title: "Merge policy",
      body: `<form class="sec-body" method="post" action="/projects/save">
<input type="hidden" name="mode" value="edit">
<input type="hidden" name="parentId" value="${escapeHtml(String(parentId ?? ""))}">
<input type="hidden" name="repo" value="${escapeHtml(repo)}">
${policyControls(problem?.policy ?? project.policy, true)}${configSaveBar({
        label: "Save policy",
        hold: saveHold(factory.deploys),
        deploy: deployChoice(problem?.deploy),
        hint: savingHint(parentId),
      })}</form>`,
    })}${section({
      title: "Skills",
      body: skillControls(
        version.value?.document,
        repo,
        parentId,
        problem?.skills ?? project.skills ?? [],
        problem?.deploy,
        saveHold(factory.deploys),
      ),
    })}${section({
      title: "T3 title",
      body: titleControls(
        repo,
        parentId,
        problem?.t3Title ?? project.t3Title ?? "",
        problem?.deploy,
        saveHold(factory.deploys),
      ),
    })}${section({
      title: "Design survey",
      body: surveyControls(
        repo,
        parentId,
        problem?.survey ?? surveySettings(project.survey),
        factory.surveys === undefined
          ? undefined
          : store.read("survey", () => factory.surveys?.status(repo)),
        problem?.deploy,
        saveHold(factory.deploys),
      ),
    })}${section({
      title: "Remove project",
      body: `<div class="row"><div class="main"><span class="subline">Stops new work on the repo. The repo itself is not changed.</span></div><div class="aside">${dialogButton(removeId, "Remove project", { variant: "danger" })}</div></div>`,
    })}${removeDialog(removeId, repo, parentId, active.ok ? active.value : undefined, saveHold(factory.deploys))}`;
    const crumbs: Crumb[] = [["Projects", "/projects"], [repo]];
    context.render(repo, body, {
      status: problem === undefined ? 200 : 400,
      lede,
      section: "/projects",
      crumbs,
    });
  }

  async function save(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const mode = form.get("mode") === "edit" ? "edit" : "add";
    let repo = (form.get("repo") ?? "").trim();
    const parsed = parsePolicy(form);
    const back = (errors: string[], policy: Policy = parsed.policy): Promise<void> => {
      const problem = { repo, policy, errors, deploy: form.get("deploy") === "on" };
      return mode === "add" ? listPage(context, problem) : editPage(context, problem);
    };
    const base = current();
    const stale = (): Promise<void> => {
      // An edit form built on an older version comes back with the policy now in force, so a
      // second submit cannot overwrite a change made meanwhile.
      const now = current()?.document.projects[repo]?.policy;
      return back(
        [
          mode === "edit"
            ? "The config changed since the page was loaded. The form now shows the policy in force; make your change again."
            : "The config changed since the page was loaded. Check the projects and save again.",
        ],
        mode === "edit" && now !== undefined ? now : parsed.policy,
      );
    };
    if (base === undefined) return back(["There is no config version to build on yet."]);
    // Staleness first, so correcting another error cannot carry an old policy onto a newer version.
    if (String(base.id) !== (form.get("parentId") ?? "")) return stale();
    if (parsed.errors.length > 0) return back(parsed.errors);
    if (!REPO.test(repo)) return back([`Name the repo as owner/name, such as you/your-repo.`]);
    if (mode === "add" && factory.github !== undefined) {
      // GitHub's own spelling, so the same repo cannot be added twice under different casing.
      try {
        repo = await factory.github.canonicalName(repo);
      } catch {
        return back([
          `Hephaestus cannot read ${repo} with gh. Check the name, and that the gh account on this host can read it.`,
        ]);
      }
      // The lookup awaited; the version it checked must still be the one the change builds on.
      if (current()?.id !== base.id) return stale();
    }
    if (mode === "add") {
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
    if (mode === "add" && existing !== undefined) {
      return back([`${existing} is already a factory project. Edit it from the list instead.`]);
    }
    if (mode === "edit" && document.projects[repo] === undefined) {
      return back([`${repo} is not a factory project any more.`]);
    }
    document.projects[repo] = { ...document.projects[repo], policy: parsed.policy };
    await publish(
      context,
      form,
      document,
      base.id,
      mode === "add" ? `Add the project ${repo}` : `Change the policy of ${repo}`,
      mode === "add" ? "added" : "saved",
      back,
    );
  }

  async function saveSkills(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const repo = form.get("repo") ?? "";
    const skills = [...new Set(form.getAll("skills"))];
    const base = current();
    const back = (errors: string[], shown: string[] = skills): Promise<void> =>
      editPage(context, {
        repo,
        policy: current()?.document.projects[repo]?.policy ?? { preset: "standard", overrides: {} },
        skills: shown,
        errors,
        deploy: form.get("deploy") === "on",
      });
    if (base?.document.projects[repo] === undefined) {
      redirect(context.response, "/projects");
      return;
    }
    if (String(base.id) !== (form.get("parentId") ?? "")) {
      // The ticks come back as they are in force, so a second submit cannot undo a change made meanwhile.
      await back(
        [
          "The config changed since the page was loaded. The form now shows the skills in force; make your change again.",
        ],
        base.document.projects[repo].skills ?? [],
      );
      return;
    }
    const document = structuredClone(base.document);
    const project = document.projects[repo];
    if (project === undefined) return;
    // No skills leaves the project as a config without project skills has it.
    if (skills.length === 0) delete project.skills;
    else project.skills = skills;
    await publish(context, form, document, base.id, `Change the skills of ${repo}`, "skills", back);
  }

  async function saveTitle(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const repo = form.get("repo") ?? "";
    const title = (form.get("t3Title") ?? "").trim();
    const base = current();
    const back = (errors: string[], shown: string = title): Promise<void> =>
      editPage(context, {
        repo,
        policy: current()?.document.projects[repo]?.policy ?? { preset: "standard", overrides: {} },
        t3Title: shown,
        errors,
        deploy: form.get("deploy") === "on",
      });
    if (base?.document.projects[repo] === undefined) {
      redirect(context.response, "/projects");
      return;
    }
    if (String(base.id) !== (form.get("parentId") ?? "")) {
      // The field comes back with the title in force, so a second submit cannot undo a change made meanwhile.
      await back(
        [
          "The config changed since the page was loaded. The form now shows the T3 title in force; make your change again.",
        ],
        base.document.projects[repo].t3Title ?? "",
      );
      return;
    }
    const document = structuredClone(base.document);
    const project = document.projects[repo];
    if (project === undefined) return;
    if (title === "") delete project.t3Title;
    else project.t3Title = title;
    await publish(
      context,
      form,
      document,
      base.id,
      `Change the T3 title of ${repo}`,
      "title",
      back,
    );
  }

  async function saveSurvey(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const repo = form.get("repo") ?? "";
    const schedule = (form.get("schedule") ?? "").trim();
    const maxText = (form.get("maxIssues") ?? "").trim();
    const shown: SurveySettings = {
      enabled: form.get("enabled") === "on",
      schedule,
      maxIssues: /^\d+$/.test(maxText) ? Number(maxText) : NaN,
    };
    const base = current();
    const back = (errors: string[], survey: SurveySettings = shown): Promise<void> =>
      editPage(context, {
        repo,
        policy: current()?.document.projects[repo]?.policy ?? { preset: "standard", overrides: {} },
        survey,
        errors,
        deploy: form.get("deploy") === "on",
      });
    if (base?.document.projects[repo] === undefined) {
      redirect(context.response, "/projects");
      return;
    }
    if (String(base.id) !== (form.get("parentId") ?? "")) {
      await back(
        [
          "The config changed since the page was loaded. The form now shows the survey settings in force; make your change again.",
        ],
        surveySettings(base.document.projects[repo].survey),
      );
      return;
    }
    const errors: string[] = [];
    if (parseCron(schedule) === undefined) {
      errors.push(
        "Give the schedule as five cron fields (minute, hour, day of month, month, weekday), such as 0 3 * * 1.",
      );
    }
    if (
      !Number.isInteger(shown.maxIssues) ||
      shown.maxIssues < 1 ||
      shown.maxIssues > MAX_SURVEY_ISSUES
    ) {
      errors.push(
        `Give the issues per run as a whole number from 1 to ${String(MAX_SURVEY_ISSUES)}.`,
      );
    }
    if (errors.length > 0) {
      await back(errors);
      return;
    }
    const document = structuredClone(base.document);
    const project = document.projects[repo];
    if (project === undefined) return;
    const unchanged =
      !shown.enabled &&
      shown.schedule === DEFAULT_SURVEY.schedule &&
      shown.maxIssues === DEFAULT_SURVEY.maxIssues;
    // An untouched survey that is off leaves the project as a config without one has it.
    if (unchanged) delete project.survey;
    else project.survey = shown;
    await publish(
      context,
      form,
      document,
      base.id,
      `${shown.enabled ? "Turn on" : "Turn off"} the design survey of ${repo}`,
      "survey",
      back,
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
    if (String(base.id) !== (form.get("parentId") ?? "")) {
      await back([
        "The config changed since the page was loaded. Check the project and try again.",
      ]);
      return;
    }
    const document = structuredClone(base.document);
    document.projects = Object.fromEntries(
      Object.entries(document.projects).filter(([name]) => name !== repo),
    );
    await publish(context, form, document, base.id, `Remove the project ${repo}`, "removed", back);
  }

  /** Creates a version from `document` on `parentId`, then approves it and starts its deploy in the background unless the owner kept it as a draft. */
  async function publish(
    { response }: RouteContext,
    form: URLSearchParams,
    document: FactoryConfig,
    parentId: number,
    message: string,
    change: keyof typeof CHANGES,
    back: (errors: string[]) => Promise<void>,
  ): Promise<void> {
    let published;
    try {
      published = publishVersion({
        store: factory.store,
        deploys: factory.deploys,
        document,
        message,
        parentId,
        deployNow: form.get("deploy") === "on",
      });
    } catch (error) {
      if (error instanceof Error) {
        await back(error instanceof ConfigValidationError ? error.problems : [error.message]);
        return;
      }
      throw error;
    }
    if (published.state === "draft") {
      redirect(response, `/config/versions/${String(published.id)}`);
    } else {
      redirect(response, `/projects?change=${change}&saved=${String(published.id)}`);
    }
  }

  /**
   * A note when the projects shown are not the ones the factory works on: no version is deployed
   * yet, or a version newer than the one edits build on is waiting. A deploy under way says nothing
   * here, since the page already shows the version it deploys and the sidebar shows how it ends.
   */
  function pending(): string {
    if (saveHold(factory.deploys) !== undefined) return "";
    const latest = read("versions", () => factory.store.latest());
    const base = read("config", () => current());
    if (!latest.ok || !base.ok || latest.value === undefined) return "";
    if (base.value !== undefined && base.value.state !== "deployed") {
      const id = String(base.value.id);
      return callout(
        "err",
        "Not deployed yet",
        `Version ${id} is ${base.value.state}, and no version is deployed, so the factory works on none of these projects yet. Name the config repo at the top of <a href="/config">Config</a>, then deploy <a href="/config/versions/${id}">version ${id}</a> from its Versions tab.`,
      );
    }
    const { id, state } = latest.value;
    if ((state !== "draft" && state !== "approved") || id === base.value?.id) return "";
    const what = state === "draft" ? "is a draft" : "is approved but not deployed";
    return callout(
      "info",
      `Version ${String(id)} ${what}`,
      `Changes here build on version ${String(base.value?.id ?? "none")}, not on version ${String(id)}. <a href="/config/versions/${String(id)}">Open version ${String(id)}</a>.`,
    );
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
  /** The skills the project's skills form held, when that form was refused. */
  skills?: string[];
  /** The title the project's T3 title form held, when that form was refused. */
  t3Title?: string;
  /** The settings the project's survey form held, when that form was refused. */
  survey?: SurveySettings;
  errors: string[];
  /** Whether the owner asked to approve and deploy, so an error page keeps that choice. */
  deploy?: boolean;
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

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function savingHint(parentId: number | undefined): string {
  return `Builds on v${String(parentId ?? "none")}.`;
}

function deployChoice(deploy: boolean | undefined): string {
  return checkbox("deploy", "Deploy now", { value: "on", checked: deploy !== false });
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
  parentId: number | undefined,
  active: readonly Task[] | undefined,
  hold: string | undefined,
): string {
  const working = active?.length ?? 0;
  const inFlight = active?.filter(mergeInFlight).length ?? 0;
  const tasks = `${working === 0 ? "" : ` ${String(working)} active ${working === 1 ? "task waits" : "tasks wait"} until you add the repo again or abandon ${working === 1 ? "it" : "them"}.`}${inFlight === 0 ? "" : ` ${String(inFlight)} ${inFlight === 1 ? "task is" : "tasks are"} merging, validating, or reverting a merge; ${inFlight === 1 ? "it finishes" : "they finish"} under the policy ${inFlight === 1 ? "it" : "they"} started with.`}`;
  return dialog({
    id,
    title: "Remove project",
    body: `<p>Remove <strong>${escapeHtml(repo)}</strong> from the factory?</p><p class="muted">The factory stops reading the repo's issues and starts no new work on it.${tasks} The repo itself is not changed.</p>`,
    action: "/projects/remove",
    fields: { repo, parentId: String(parentId ?? ""), deploy: "on" },
    submit: "Remove and deploy",
    danger: true,
    hold,
  });
}

/**
 * The form that picks the skills a project's factory threads load. A skill every factory thread
 * loads is named rather than offered, unless the project loads it too, so saving keeps it.
 */
function skillControls(
  config: FactoryConfig | undefined,
  repo: string,
  parentId: number | undefined,
  loaded: readonly string[],
  deploy: boolean | undefined,
  hold: string | undefined,
): string {
  const every = config?.factory.threadSkills ?? [];
  const names = Object.keys(config?.skills ?? {})
    .filter((name) => !every.includes(name) || loaded.includes(name))
    .sort((a, b) => a.localeCompare(b));
  const choices = names
    .map((name) => {
      const description = skillDescription(config?.skills[name] ?? {});
      return `<label class="check"><input type="checkbox" name="skills" value="${escapeHtml(name)}"${loaded.includes(name) ? " checked" : ""}><span><strong>${escapeHtml(name)}</strong>${description === undefined ? "" : ` <span class="muted">${escapeHtml(description)}</span>`}</span></label>`;
    })
    .join("");
  const shared =
    every.length === 0 ? "" : ` Every thread already loads ${escapeHtml(every.join(", "))}.`;
  const intro = `<p class="hint">Loaded only by threads for ${escapeHtml(repo)}.${shared}</p>`;
  if (names.length === 0) {
    return `<div class="sec-body">${intro}<p class="hint">No other skills yet. Add one on <a href="/config/agents">Agents</a>.</p></div>`;
  }
  return `<form class="sec-body" method="post" action="/projects/skills"><input type="hidden" name="parentId" value="${escapeHtml(String(parentId ?? ""))}"><input type="hidden" name="repo" value="${escapeHtml(repo)}">${intro}<fieldset><legend class="sr-only">Skills</legend>${choices}</fieldset>${configSaveBar(
    {
      label: "Save skills",
      hold,
      deploy: deployChoice(deploy),
      hint: savingHint(parentId),
    },
  )}</form>`;
}

/**
 * The form that turns the project's design survey on or off and sets its schedule and its cap,
 * with when it runs next and how its last run ended. `status` is undefined where nothing runs
 * surveys.
 */
function surveyControls(
  repo: string,
  parentId: number | undefined,
  survey: SurveySettings,
  status: Read<SurveyStatus | undefined> | undefined,
  deploy: boolean | undefined,
  hold: string | undefined,
): string {
  const intro = `<p class="hint">Reads the default branch of ${escapeHtml(repo)} on a schedule for design drift that no single pull request shows, such as one concept spread over several modules, and files each finding as an issue with acceptance criteria. Findings wait for you on <a href="/triage">Triage</a>. The survey changes no code, and skips a finding an open issue already covers.</p>`;
  const zone = hostTimeZone();
  const fields = `${checkbox("enabled", "Run the design survey", { value: "on", checked: survey.enabled })}${input(
    "schedule",
    "Schedule",
    {
      value: survey.schedule,
      placeholder: DEFAULT_SURVEY.schedule,
      maxlength: 100,
      autocomplete: "off",
      hint: `Five cron fields (minute, hour, day of month, month, weekday), read in the host's time zone (${escapeHtml(zone)}). ${escapeHtml(DEFAULT_SURVEY.schedule)} runs every Monday at 03:00.`,
    },
  )}${input("maxIssues", "Most issues per run", {
    type: "number",
    value: Number.isNaN(survey.maxIssues) ? "" : String(survey.maxIssues),
    inputmode: "numeric",
    hint: `From 1 to ${String(MAX_SURVEY_ISSUES)}. A run files no more than this.`,
  })}`;
  return `<form class="sec-body" method="post" action="/projects/survey"><input type="hidden" name="parentId" value="${escapeHtml(String(parentId ?? ""))}"><input type="hidden" name="repo" value="${escapeHtml(repo)}">${intro}${surveyState(survey, status)}${fields}${configSaveBar(
    {
      label: "Save survey",
      hold,
      deploy: deployChoice(deploy),
      hint: savingHint(parentId),
    },
  )}</form>`;
}

/** When the survey runs next and how its last run ended, as one line; empty when there is nothing to say. */
function surveyState(
  survey: SurveySettings,
  status: Read<SurveyStatus | undefined> | undefined,
): string {
  if (status === undefined || !status.ok || status.value === undefined) return "";
  const now = Date.now();
  const { nextRunAt, running, last } = status.value;
  const parts: string[] = [];
  if (running) parts.push(statusText("run", "Running now"));
  else if (survey.enabled && nextRunAt !== undefined)
    parts.push(`Next run ${when(nextRunAt, now)}.`);
  if (last !== undefined && last.endedAt !== null) {
    const filed =
      last.filed.length === 0
        ? "filed nothing"
        : `filed ${last.filed.map((number) => `<a href="https://github.com/${escapeHtml(last.repo)}/issues/${String(number)}">#${String(number)}</a>`).join(", ")}`;
    parts.push(
      last.outcome === "failed"
        ? `Last run ${when(last.endedAt, now)} failed: ${escapeHtml(last.error ?? "")}${last.filed.length === 0 ? "" : ` It ${filed}.`}`
        : `Last run ${when(last.endedAt, now)} ${filed}.`,
    );
  }
  return parts.length === 0 ? "" : `<p class="hint">${parts.join(" ")}</p>`;
}

/** The form that names the project's factory clone in T3; blank leaves the default. */
function titleControls(
  repo: string,
  parentId: number | undefined,
  title: string,
  deploy: boolean | undefined,
  hold: string | undefined,
): string {
  const fallback = t3ProjectTitle(repo, undefined);
  return `<form class="sec-body" method="post" action="/projects/title"><input type="hidden" name="parentId" value="${escapeHtml(String(parentId ?? ""))}"><input type="hidden" name="repo" value="${escapeHtml(repo)}">${input(
    "t3Title",
    "Title in T3",
    {
      value: title,
      placeholder: fallback,
      maxlength: MAX_T3_TITLE,
      autocomplete: "off",
      required: false,
      hint: `The name a worker's T3 lists the factory's clone under. Leave it blank for ${fallback}. A worker that already has the clone keeps the title it was registered under.`,
    },
  )}${configSaveBar({
    label: "Save title",
    hold,
    deploy: deployChoice(deploy),
    hint: savingHint(parentId),
  })}</form>`;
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

/** What each preset sets, since the page cannot update the hint when the preset changes. */
function presetHint(name: SettingName): string {
  const values = PRESET_CHOICES.map(([preset]) => presetValue(preset, name));
  return values.every((value) => value === values[0])
    ? `Every preset: ${values[0] ?? ""}.`
    : `By preset: ${PRESET_CHOICES.map(([preset], index) => `${preset}: ${values[index] ?? ""}`).join("; ")}.`;
}

/**
 * The preset choices, and each setting that can differ from the preset behind a fold.
 * `inSection` hides the legend where a section heading already names the form.
 */
function policyControls(policy: Policy, inSection = false): string {
  const choices = PRESET_CHOICES.map(
    ([name, text]) =>
      `<label class="choice"><input type="radio" name="preset" value="${name}"${name === policy.preset ? " checked" : ""}><strong>${name}</strong><span class="hint">${escapeHtml(text)}</span></label>`,
  ).join("");
  const changed = Object.keys(policy.overrides).length;
  return `<fieldset><legend${inSection ? ' class="sr-only"' : ""}>Policy preset</legend><div class="choices">${choices}</div></fieldset>${fold(
    `Customize the preset${changed === 0 ? "" : ` (${String(changed)} changed)`}`,
    SETTINGS.map((entry) => settingRow(entry, policy)).join(""),
    changed > 0,
  )}`;
}

function settingRow(entry: (typeof SETTINGS)[number], policy: Policy): string {
  const { name } = entry;
  const override = policy.overrides[name];
  const id = `s-${name}`;
  const hint = `${entry.help === "" ? "" : `${escapeHtml(entry.help)} `}${escapeHtml(presetHint(name))}`;
  if (LIST_SETTINGS.has(name)) {
    const custom = Array.isArray(override);
    const shown = custom ? override.join("\n") : "";
    // The list sits under the hint because no script is there to show it only for a custom list.
    return setting(
      `${id}-mode`,
      entry.label,
      `${hint}<textarea id="${id}" name="${name}" rows="2" aria-label="${escapeHtml(entry.label)}: custom list, one per line">${escapeHtml(shown)}</textarea><input type="hidden" name="${name}.shown" value="${escapeHtml(shown)}">`,
      selectControl(
        `${name}.mode`,
        [
          ["preset", "Preset"],
          ["custom", "Custom list"],
        ],
        custom ? "custom" : "preset",
        { id: `${id}-mode` },
      ),
    );
  }
  if (NUMBER_SETTINGS.has(name)) {
    return setting(
      id,
      entry.label,
      hint,
      `<input type="number" id="${id}" name="${name}" min="0" step="1" value="${override === undefined ? "" : escapeHtml(String(override))}" placeholder="Preset">`,
    );
  }
  return setting(
    id,
    entry.label,
    hint,
    selectControl(
      name,
      [
        ["", "Preset"],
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
