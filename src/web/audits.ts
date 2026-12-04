import {
  AUDIT_ADMISSIONS,
  AUDIT_DEFAULTS,
  AUDIT_PRESETS,
  MAX_AUDIT_ISSUES,
  MAX_AUDIT_NAME,
  MAX_AUDIT_TEXT,
  auditFaults,
  auditSettings,
  projectAudits,
  type AuditAdmission,
  type AuditFault,
  type AuditPreset,
  type AuditSettings,
} from "../config/audit.js";
import { ConfigValidationError, type FactoryConfig } from "../config/document.js";
import type { ConfigVersion } from "../config/store.js";
import type { AuditRun, AuditStatus, RunNow } from "../factory/audit.js";
import { hostTimeZone } from "../factory/reports.js";
import { duration } from "../host-health.js";
import {
  failureNotice,
  notice,
  withNotice,
  type FactoryPages,
  type NoticeKey,
  type Read,
} from "./factory.js";
import {
  callout,
  checkbox,
  dialog,
  dialogButton,
  empty,
  backTo,
  escapeHtml,
  gridRowList,
  hiddenFields,
  lookup,
  postButton,
  rowList,
  section,
  selectControl,
  setting,
  statusText,
  textarea,
  when,
  type Crumb,
} from "./html.js";
import { redirect, type Route, type RouteContext, type StoreReads } from "./http.js";
import {
  formText,
  savedNotice,
  shownVersion,
  versionSaveBar,
  type SavedChange,
} from "./config-page.js";
import {
  SCHEDULE_PICKER_SCRIPT_TAG,
  cronFields,
  cronFieldsFrom,
  cronPicker,
  fieldsCron,
  type CronFields,
} from "./schedule-picker.js";
import { cronSummary } from "./schedule-words.js";
import { UNCHANGED_SCRIPT_TAG } from "./unchanged.js";
import { publishVersion, saveHold } from "./versions.js";

const REPO = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";

/** How the pages name each admission choice. */
const ADMISSION_TEXT: Record<AuditAdmission, string> = {
  triage: "Wait on Triage",
  auto: "Admit on filing",
};

/** The change each audit save makes, by the change its redirect to the project page carries. */
const CHANGES: Record<string, SavedChange> = {
  audit: { title: "Audit saved", effect: "its schedule applies within a minute" },
  "audit-removed": { title: "Audit removed", effect: "it runs no more" },
};

/** The notice the project page shows after an audit save sent the owner back to it. */
export function auditSavedNotice(
  url: URL,
  factory: Pick<FactoryPages, "store" | "deploys">,
): string {
  const change = lookup(CHANGES, url.searchParams.get("change"));
  return change === undefined ? "" : savedNotice(url, factory, change);
}

/** The page of one audit. A name may hold any character, so the path carries it encoded. */
function auditPath(repo: string, name: string): string {
  return `/projects/${repo}/audits/${encodeURIComponent(name)}`;
}

function newAuditPath(repo: string, preset?: string): string {
  return `/projects/${repo}/new-audit${preset === undefined ? "" : `?preset=${preset}`}`;
}

/** Where an audit stands, as the project page and the audit's page read it. */
type Statuses = Read<Map<string, AuditStatus>> | undefined;

/**
 * Reads where each audit of repo stands through the request's store reads, so a failed read
 * shows the page's store error banner; undefined where nothing runs audits.
 */
export function auditStatuses(
  factory: Pick<FactoryPages, "audits">,
  repo: string,
  store: StoreReads,
): Statuses {
  const { audits } = factory;
  return audits === undefined ? undefined : store.read("audits", () => audits.status(repo));
}

/** When an audit runs next, as safe HTML: running now, the time, or off. */
function nextText(audit: AuditSettings, status: AuditStatus | undefined, now: number): string {
  if (status?.running === true) return statusText("run", "Running now");
  if (!audit.enabled) return statusText("off", "Off");
  return status?.nextRunAt === undefined ? "" : when(status.nextRunAt, now);
}

/** How an ended run came out, as safe HTML: skipped and why, or failed or not, with the issues it filed. */
function outcomeText(repo: string, run: AuditRun): string {
  if (run.outcome === "skipped") return `Skipped: ${escapeHtml(run.error ?? "")}`;
  const links = run.filed
    .map(
      (number) =>
        `<a href="https://github.com/${escapeHtml(repo)}/issues/${String(number)}">#${String(number)}</a>`,
    )
    .join(", ");
  if (run.outcome === "failed") {
    const failed = statusText("bad", "Failed");
    // A run keeps the issues it filed before it failed, and they wait for the owner all the same.
    return links === "" ? failed : `${failed}, filed ${links}`;
  }
  return links === "" ? "Filed nothing" : `Filed ${links}`;
}

/** How the audit's last run ended, as safe HTML. */
function lastText(repo: string, status: AuditStatus | undefined): string {
  const last = status?.last;
  if (last === undefined || last.endedAt === null) return '<span class="muted">Never run</span>';
  return outcomeText(repo, last);
}

/** How long a run took, as "under 1 min" or minutes and up. */
function runDuration(ms: number | null): string {
  if (ms === null) return "";
  return ms < 60_000 ? "under 1 min" : duration(Math.floor(ms / 1000));
}

/**
 * The audit page's Recent runs section: each of the audit's last ended runs, newest first, with
 * its outcome, start, duration, calls, and the auditor's summary.
 */
function recentRunsSection(repo: string, runs: Read<AuditRun[]>, now: number): string {
  if (!runs.ok) return "";
  const rows = runs.value.map((run) => {
    const lines = (run.summary ?? "")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => `<span class="line">${escapeHtml(line)}</span>`);
    const failure =
      run.outcome === "failed" && run.error !== null
        ? `<span class="line">${escapeHtml(run.error)}</span>`
        : "";
    // A skipped run started no auditor session, so it has no summary to miss.
    const summary =
      run.outcome === "skipped"
        ? ""
        : lines.length === 0
          ? '<span class="line"><em>No summary: the auditor ended the run without one.</em></span>'
          : lines.join("");
    const calls = `${String(run.calls)} ${run.calls === 1 ? "call" : "calls"}`;
    const took = runDuration(run.durationMs);
    return {
      title: "",
      titleHtml: outcomeText(repo, run),
      sub: `${failure}${summary}`,
      aside: `${when(run.startedAt, now)}<span class="muted">${escapeHtml(took === "" ? calls : `${took}, ${calls}`)}</span>`,
    };
  });
  return section({
    title: "Recent runs",
    body:
      rows.length === 0
        ? empty("No run has ended yet.")
        : `<div class="audit-runs">${rowList(rows)}</div>`,
  });
}

/** The notice a Run now press leads to, by what asking for the run did. */
const RUN_NOW_NOTICES: Record<RunNow, NoticeKey> = {
  queued: "audit-queued",
  "already-queued": "audit-already-queued",
  running: "audit-running",
  unknown: "audit-unknown",
};

const RUN_NOW = "/projects/audits/run";

/** What the Run now button shows: off, with why, while a run of the audit waits or runs. */
function runNowButton(status: AuditStatus | undefined): {
  label: string;
  disabled?: true;
  title?: string;
} {
  if (status?.running === true) {
    return { label: "Running", disabled: true, title: "A run of this audit is in progress." };
  }
  if (status?.queued === true) {
    return { label: "Queued", disabled: true, title: "A run of this audit waits for its turn." };
  }
  return { label: "Run now" };
}

function capText(maxIssues: number): string {
  return `${String(maxIssues)} per run`;
}

/**
 * The project page's Audits section: each audit with its schedule in words, run state, and Run
 * now, and Add audit. The page is one form, so each Run now button submits a form of its own
 * from forms, which go after the page's form.
 */
export function auditsSection(
  repo: string,
  project: FactoryConfig["projects"][string],
  statuses: Statuses,
): { section: string; forms: string } {
  const audits = projectAudits(project);
  const now = Date.now();
  const zone = hostTimeZone();
  const byName = statuses?.ok === true ? statuses.value : undefined;
  const add = `<a class="btn" href="${escapeHtml(newAuditPath(repo))}">Add audit</a>`;
  const runs = statuses !== undefined;
  const formId = (index: number): string => `run-audit-${String(index)}`;
  const rows = audits.map((audit, index) => {
    const status = byName?.get(audit.name);
    const button = runNowButton(status);
    return {
      cells: [
        `<a class="title" href="${escapeHtml(auditPath(repo, audit.name))}">${escapeHtml(audit.name)}</a>`,
        escapeHtml(cronSummary(audit.schedule, zone, now) ?? ""),
        escapeHtml(capText(audit.maxIssues)),
        escapeHtml(ADMISSION_TEXT[audit.admission]),
        nextText(audit, status, now),
        lastText(repo, status),
        ...(runs
          ? [
              `<button type="submit" form="${formId(index)}"${button.disabled === true ? " disabled" : ""}${button.title === undefined ? "" : ` title="${escapeHtml(button.title)}"`}>${escapeHtml(button.label)}</button>`,
            ]
          : []),
      ],
    };
  });
  const forms = runs
    ? audits
        .map(
          (audit, index) =>
            `<form id="${formId(index)}" method="post" action="${RUN_NOW}" hidden>${hiddenFields({ repo, name: audit.name, back: `/projects/${repo}` })}</form>`,
        )
        .join("")
    : "";
  const intro = `<p class="note">Each audit reads the default branch on its schedule for the goal you give it, and files each finding that meets its evidence bar as an issue that waits on <a href="/triage">Triage</a> or, as its admission says, becomes a task. Audits change no code and run none.</p>`;
  return {
    forms,
    section: section({
      title: "Audits",
      right: add,
      body: `${intro}${
        rows.length === 0
          ? empty("No audit yet.")
          : `<div class="audits">${gridRowList(
              [
                { label: "Audit", className: "c-audit" },
                { label: "Schedule", className: "c-sched" },
                { label: "Cap", className: "c-cap" },
                { label: "Admission", className: "c-adm" },
                { label: "Next run", className: "c-next" },
                { label: "Last run", className: "c-last" },
                ...(runs ? [{ label: "", className: "c-run" }] : []),
              ],
              rows,
              `minmax(0, 1fr) minmax(0, 1fr) 80px 136px 128px minmax(0, 1fr)${runs ? " auto" : ""}`,
            )}</div>`
      }`,
    }),
  };
}

/** What the audit form holds: the audit, and the name it had before, empty for a new one. */
interface AuditForm {
  audit: AuditSettings;
  original: string;
  /** The cap as typed, so a refused one comes back as typed. */
  maxText: string;
  /** The schedule's controls as set, so a refused one comes back as set. */
  scheduleFields: CronFields;
}

interface Problem {
  form: AuditForm;
  errors: string[];
  sent: URLSearchParams;
}

/** The audit pages: a new audit from a preset, each audit's settings, and their save and remove. */
export function auditRoutes(factory: FactoryPages): Route[] {
  return [
    {
      method: "GET",
      path: new RegExp(`^/projects/(${REPO})/new-audit$`),
      handle: (context) => {
        renderAudit(context, context.params[0] ?? "", undefined);
      },
    },
    {
      method: "GET",
      path: new RegExp(`^/projects/(${REPO})/audits/([^/]+)$`),
      handle: (context) => {
        // A name that does not decode names no audit, so the page answers 404.
        renderAudit(context, context.params[0] ?? "", decoded(context.params[1] ?? "") ?? "");
      },
    },
    { method: "POST", path: /^\/projects\/audits\/save$/, handle: (context) => save(context) },
    { method: "POST", path: /^\/projects\/audits\/remove$/, handle: (context) => remove(context) },
    { method: "POST", path: /^\/projects\/audits\/run$/, handle: (context) => runNow(context) },
  ];

  /** Queues one run of the audit; the scheduler refuses a second while one waits or runs. */
  async function runNow(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const back = backTo(form.get("back"), "/projects");
    const { audits } = factory;
    let key: NoticeKey;
    try {
      key =
        RUN_NOW_NOTICES[
          audits?.request(form.get("repo") ?? "", form.get("name") ?? "") ?? "unknown"
        ];
    } catch (error) {
      key = failureNotice(error, "action-failed");
    }
    redirect(context.response, withNotice(back, key));
  }

  function current(): ConfigVersion | undefined {
    return shownVersion(factory);
  }

  /** The audit page: an existing audit by name, or a new one when name is undefined. */
  function renderAudit(
    context: RouteContext,
    repo: string,
    name: string | undefined,
    problem?: Problem,
  ): void {
    const { store, url } = context;
    const version = store.read("config", () => current());
    if (!version.ok) {
      context.render("Audit", store.banner, { section: "/projects" });
      return;
    }
    const base = version.value;
    const project = base?.document.projects[repo];
    const audit =
      name === undefined ? undefined : projectAudits(project).find((each) => each.name === name);
    if (
      base === undefined ||
      project === undefined ||
      (name !== undefined && audit === undefined)
    ) {
      context.notFound(
        "No such audit",
        project === undefined
          ? `${escapeHtml(repo)} is not a factory project.`
          : `${escapeHtml(repo)} has no audit named ${escapeHtml(name ?? "")}.`,
        { section: "/projects", crumbs: [["Projects", "/projects"], ["Not found"]] },
      );
      return;
    }
    const isNew = audit === undefined;
    const preset =
      AUDIT_PRESETS.find((each) => each.id === url.searchParams.get("preset")) ?? AUDIT_PRESETS[0];
    const shown: AuditForm =
      problem?.form ??
      (audit === undefined
        ? fromPreset(preset)
        : {
            audit,
            original: audit.name,
            maxText: String(audit.maxIssues),
            scheduleFields: cronFields(audit.schedule),
          });
    const status = audit === undefined ? undefined : auditStatuses(factory, repo, store);
    const state = status?.ok === true ? status.value.get(audit?.name ?? "") : undefined;
    const now = Date.now();
    const zone = hostTimeZone();
    const picker =
      isNew && problem === undefined && preset !== undefined
        ? `<div class="pick"><span class="muted">Start from</span><div class="presets" role="group" aria-label="Preset">${AUDIT_PRESETS.map(
            (each) =>
              `<a class="preset" href="${escapeHtml(newAuditPath(repo, each.id))}"${each.id === preset.id ? ' aria-current="true"' : ""}><strong>${escapeHtml(each.label)}</strong><span class="hint">${escapeHtml(each.summary)}</span></a>`,
          ).join("")}</div></div>`
        : "";
    const { audits } = factory;
    const recent =
      audit === undefined || audits === undefined
        ? ""
        : recentRunsSection(
            repo,
            store.read("audits", () => audits.recent(repo, audit.name)),
            now,
          );
    const removeId = "remove-audit";
    const form = `${picker}<form class="form wide" method="post" action="/projects/audits/save">
<input type="hidden" name="parentId" value="${escapeHtml(String(base.id))}">
<input type="hidden" name="repo" value="${escapeHtml(repo)}">
<input type="hidden" name="original" value="${escapeHtml(shown.original)}">
${section({ title: "Audit", body: auditControls(shown, zone, now) })}${
      isNew
        ? ""
        : section({
            title: "Remove audit",
            body: `<div class="row"><div class="main"><span class="subline">Stops its runs. Findings it filed stay where they are.</span></div><div class="aside">${dialogButton(removeId, "Remove audit", { variant: "danger" })}</div></div>`,
          })
    }${versionSaveBar(factory, base, problem?.sent)}</form>`;
    const removal =
      audit === undefined
        ? ""
        : dialog({
            id: removeId,
            title: "Remove audit",
            body: `<p>Remove the audit <strong>${escapeHtml(audit.name)}</strong> from ${escapeHtml(repo)}?</p>`,
            action: "/projects/audits/remove",
            fields: { repo, name: audit.name, parentId: String(base.id), deploy: "on" },
            submit: "Remove and deploy",
            danger: true,
            hold: saveHold(factory.deploys),
          });
    const errors =
      problem === undefined || problem.errors.length === 0
        ? ""
        : callout(
            "err",
            "Not saved",
            problem.errors.map((error) => escapeHtml(error)).join("<br>"),
          );
    const button = runNowButton(state);
    const run =
      audit === undefined || factory.audits === undefined
        ? undefined
        : postButton(RUN_NOW, button.label, {
            fields: { repo, name: audit.name, back: auditPath(repo, audit.name) },
            ...(button.disabled === true ? { disabled: true } : {}),
            ...(button.title === undefined ? {} : { title: button.title }),
          });
    const facts =
      audit === undefined
        ? []
        : [
            escapeHtml(cronSummary(audit.schedule, zone, now) ?? ""),
            `next run: ${nextText(audit, state, now) || "not set"}`,
            `last run: ${lastText(repo, state)}`,
          ];
    const crumbs: Crumb[] = [
      ["Projects", "/projects"],
      [repo, `/projects/${repo}`],
      [audit === undefined ? "New audit" : audit.name],
    ];
    context.render(
      audit === undefined ? "New audit" : audit.name,
      `${store.banner}${notice(url)}${errors}${recent}${form}${removal}${UNCHANGED_SCRIPT_TAG}${SCHEDULE_PICKER_SCRIPT_TAG}`,
      {
        status: problem === undefined ? 200 : 400,
        ...(facts.length === 0
          ? {}
          : {
              lede: `<span class="facts">${facts.map((fact) => `<span>${fact}</span>`).join("")}</span>`,
            }),
        ...(run === undefined ? {} : { actions: run }),
        section: "/projects",
        crumbs,
      },
    );
  }

  async function save(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const repo = form.get("repo") ?? "";
    const typed = typedAudit(form);
    const original = typed.original === "" ? undefined : typed.original;
    const back = (errors: string[]): void => {
      renderAudit(context, repo, original, { form: typed, errors, sent: form });
    };
    const version = context.store.read("config", () => current());
    if (!version.ok) {
      context.storeDown("Audit", { section: "/projects" });
      return;
    }
    const base = version.value;
    const project = base?.document.projects[repo];
    if (base === undefined || project === undefined) {
      redirect(context.response, "/projects");
      return;
    }
    const audits = project.audits ?? [];
    const index = original === undefined ? -1 : audits.findIndex((each) => each.name === original);
    if (original !== undefined && index === -1) {
      redirect(context.response, `/projects/${repo}`);
      return;
    }
    if (String(base.id) !== (form.get("parentId") ?? "")) {
      back([
        "The config changed since the page was loaded. Check the audit against the version in force and save again.",
      ]);
      return;
    }
    const errors = auditErrors(
      typed,
      audits.filter((_, at) => at !== index).map((each) => each.name),
    );
    if (errors.length > 0) {
      back(errors);
      return;
    }
    const was = index === -1 ? undefined : audits[index];
    const next = typed.audit;
    if (was !== undefined && sameAudit(auditSettings(was), next)) {
      back([`Nothing to save: the form matches version ${String(base.id)}.`]);
      return;
    }
    const document = structuredClone(base.document);
    const list = [...audits];
    if (index === -1) list.push(next);
    else list[index] = next;
    const target = document.projects[repo];
    if (target === undefined) return;
    target.audits = list;
    const message =
      was === undefined
        ? `Add the audit ${next.name} to ${repo}`
        : auditSettings(was).enabled !== next.enabled
          ? `${next.enabled ? "Turn on" : "Turn off"} the audit ${next.name} of ${repo}`
          : `Change the audit ${was.name} of ${repo}`;
    publish(context, form, document, base.id, message, "audit", repo, back);
  }

  async function remove(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const repo = form.get("repo") ?? "";
    const name = form.get("name") ?? "";
    const version = context.store.read("config", () => current());
    if (!version.ok) {
      context.storeDown("Audit", { section: "/projects" });
      return;
    }
    const base = version.value;
    const project = base?.document.projects[repo];
    const audits = project?.audits ?? [];
    const audit = audits.find((each) => each.name === name);
    if (base === undefined || project === undefined || audit === undefined) {
      redirect(context.response, project === undefined ? "/projects" : `/projects/${repo}`);
      return;
    }
    const back = (errors: string[]): void => {
      const settings = auditSettings(audit);
      renderAudit(context, repo, name, {
        form: {
          audit: settings,
          original: name,
          maxText: String(settings.maxIssues),
          scheduleFields: cronFields(settings.schedule),
        },
        errors,
        sent: form,
      });
    };
    if (String(base.id) !== (form.get("parentId") ?? "")) {
      back(["The config changed since the page was loaded. Check the audit and try again."]);
      return;
    }
    const document = structuredClone(base.document);
    const target = document.projects[repo];
    if (target === undefined) return;
    const kept = audits.filter((each) => each.name !== name);
    if (kept.length === 0) delete target.audits;
    else target.audits = kept;
    publish(
      context,
      form,
      document,
      base.id,
      `Remove the audit ${name} from ${repo}`,
      "audit-removed",
      repo,
      back,
    );
  }

  /** Creates a version from document, then approves and deploys it unless the owner kept it as a draft. */
  function publish(
    { response }: RouteContext,
    form: URLSearchParams,
    document: FactoryConfig,
    parentId: number,
    message: string,
    change: keyof typeof CHANGES,
    repo: string,
    back: (errors: string[]) => void,
  ): void {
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
        back(error instanceof ConfigValidationError ? error.problems : [error.message]);
        return;
      }
      throw error;
    }
    redirect(
      response,
      published.state === "draft"
        ? `/settings/versions/${String(published.id)}`
        : `/projects/${repo}?change=${change}&saved=${String(published.id)}`,
    );
  }
}

function sameAudit(a: AuditSettings, b: AuditSettings): boolean {
  return (Object.keys(a) as (keyof AuditSettings)[]).every((key) => a[key] === b[key]);
}

function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function fromPreset(preset: AuditPreset | undefined): AuditForm {
  return {
    scheduleFields: cronFields(AUDIT_DEFAULTS.schedule),
    audit: {
      ...AUDIT_DEFAULTS,
      name: preset?.name ?? "",
      goal: preset?.goal ?? "",
      evidence: preset?.evidence ?? "",
    },
    original: "",
    maxText: String(AUDIT_DEFAULTS.maxIssues),
  };
}

function typedAudit(form: URLSearchParams): AuditForm {
  const maxText = (form.get("maxIssues") ?? "").trim();
  const admission = form.get("admission") ?? "";
  const scheduleFields = cronFieldsFrom(form);
  return {
    scheduleFields,
    audit: {
      name: (form.get("name") ?? "").trim(),
      goal: formText(form, "goal").trim(),
      evidence: formText(form, "evidence").trim(),
      // An unreadable time leaves no schedule, which auditFaults refuses.
      schedule: fieldsCron(scheduleFields) ?? "",
      maxIssues: /^\d+$/.test(maxText) ? Number(maxText) : NaN,
      // Kept as sent, so auditFaults refuses a value the select does not offer.
      admission: admission as AuditAdmission,
      enabled: form.get("enabled") === "on",
    },
    original: form.get("original") ?? "",
    maxText,
  };
}

/** How the form words each fault the audit checks find. */
const FAULT_ERRORS: Record<AuditFault, (form: AuditForm) => string> = {
  name: () =>
    `Give the audit a name of 1 to ${String(MAX_AUDIT_NAME)} characters that is not only dots.`,
  duplicate: ({ audit }) =>
    `The project already has an audit named ${audit.name}. Give this one another name.`,
  goal: () => `Give the audit a goal of at most ${String(MAX_AUDIT_TEXT)} characters.`,
  evidence: () => `Give the audit an evidence bar of at most ${String(MAX_AUDIT_TEXT)} characters.`,
  enabled: () => "Turn the audit on or off.",
  schedule: ({ scheduleFields }) =>
    scheduleFields.cron.trim() === ""
      ? "Give the time of day as HH:MM on a 24-hour clock, such as 03:00."
      : "Give the Advanced cron as five fields (minute, hour, day of month, month, weekday), such as 0 3 * * 1.",
  maxIssues: () =>
    `Give the issues per run as a whole number from 1 to ${String(MAX_AUDIT_ISSUES)}.`,
  admission: () => "Choose whether findings wait on Triage or are admitted on their own.",
};

/** Why the form cannot be saved, in the form's words; others are the project's other audits. */
function auditErrors(form: AuditForm, others: readonly string[]): string[] {
  return auditFaults({ ...form.audit }, others).map((fault) => FAULT_ERRORS[fault](form));
}

/** The audit's settings, as the form edits them. */
function auditControls(
  { audit, maxText, scheduleFields }: AuditForm,
  zone: string,
  now: number,
): string {
  const text = (name: "goal" | "evidence", label: string, value: string, hint: string): string =>
    textarea(name, label, { value, hint, rows: 8, maxlength: MAX_AUDIT_TEXT });
  return `${setting(
    "name",
    "Name",
    "Unique in the project. Triage labels each finding with it. A new name starts the schedule again.",
    `<input type="text" id="name" name="name" class="w-240" value="${escapeHtml(audit.name)}" maxlength="${String(MAX_AUDIT_NAME)}" autocomplete="off" required>`,
  )}${setting("enabled", "Run this audit", "", checkbox("enabled", "On", { value: "on", checked: audit.enabled }))}${text(
    "goal",
    "Goal",
    audit.goal,
    "What the auditor looks for in the default branch.",
  )}${text(
    "evidence",
    "Evidence bar",
    audit.evidence,
    "What each finding must show. A finding without it is not filed.",
  )}${setting(
    "time",
    "Schedule",
    `The days and time it runs, in the host's time zone (${escapeHtml(zone)}).`,
    cronPicker(scheduleFields, { placeholder: AUDIT_DEFAULTS.schedule, timeZone: zone, now }),
  )}${setting(
    "maxIssues",
    "Most issues per run",
    `From 1 to ${String(MAX_AUDIT_ISSUES)}.`,
    `<input type="number" id="maxIssues" name="maxIssues" class="w-72" min="1" max="${String(MAX_AUDIT_ISSUES)}" inputmode="numeric" value="${escapeHtml(maxText)}" required>`,
  )}${setting(
    "admission",
    "Admission",
    "Wait on Triage: you admit or reject each finding. Admit on filing: each finding becomes a task when it is filed. A run's cap shrinks by the findings still waiting, or with Admit on filing, by the unfinished tasks of its findings; a run with none left is skipped.",
    selectControl(
      "admission",
      AUDIT_ADMISSIONS.map((each) => [each, ADMISSION_TEXT[each]] as const),
      audit.admission,
    ),
  )}`;
}
