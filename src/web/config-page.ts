import {
  ConfigValidationError,
  normalizeConfig,
  validateConfig,
  type FactoryConfig,
} from "../config/document.js";
import { SettingValidationError } from "../config/settings.js";
import type { ConfigVersion } from "../config/store.js";
import type { FactoryPages } from "./factory.js";
import {
  backTo,
  callout,
  checkbox,
  dialog,
  dialogButton,
  escapeHtml,
  icon,
  input,
  tabs,
} from "./html.js";
import { redirect, type PageOptions, type Route, type RouteContext } from "./http.js";
import { UNCHANGED_SCRIPT_TAG } from "./unchanged.js";
import { publishVersion, saveHold } from "./versions.js";

type ConfigTab =
  "factory" | "models" | "agents" | "chat" | "reports" | "changes" | "versions" | "json";

/** The forms first, then the log of saved settings, the versions, and the whole versioned config. */
const TABS: readonly (readonly [ConfigTab, string, string])[] = [
  ["factory", "/settings", "Factory"],
  ["models", "/settings/models", "Models"],
  ["agents", "/settings/agents", "Agents"],
  ["chat", "/settings/chat", "Chat"],
  ["reports", "/settings/reports", "Reports"],
  ["changes", "/settings/changes", "Changes"],
  ["versions", "/settings/versions", "Versions"],
  ["json", "/settings/json", "JSON"],
];

const REPO_DIALOG = "config-repo";
const REPO_PATH = "/settings/repo";
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_HINT = "As owner/name. Created, private, on the first deploy.";

/** What the pages that change the chat and planning model say about when a change applies. */
export const AT_ONCE = "Applies at once, outside config versions.";

export const STALE =
  "The config changed since the page was loaded. Check what you changed and save again.";

/**
 * A warning that holds the forms while no config repo is named. Nothing
 * deploys without one, so it shows on every tab.
 */
function repoWarning(factory: FactoryPages, back: string): string {
  if (factory.configRepo === undefined) return "";
  const slug = factory.configRepo();
  if (slug !== undefined && slug !== "") return "";
  return callout(
    "warn",
    "Name the config repo",
    "Workers fetch config versions from a private GitHub repo. Nothing deploys until one is named. It is created on the first deploy.",
    factory.setConfigRepo === undefined
      ? ""
      : `<form class="repo-form" method="post" action="${REPO_PATH}"><input type="hidden" name="back" value="${escapeHtml(back)}">${input("slug", "Private config repo, as owner/name", { placeholder: "owner/hephaestus-config" })}<button type="submit" class="primary">Save repo</button></form>`,
  );
}

/** The config repo as a fact on Versions, with a Change dialog; nothing while none is named. */
export function repoFact(factory: FactoryPages): string {
  if (factory.configRepo === undefined) return "";
  const slug = factory.configRepo();
  if (slug === undefined || slug === "") return "";
  const change =
    factory.setConfigRepo === undefined
      ? ""
      : ` ${dialogButton(REPO_DIALOG, "Change", { variant: "link" })}${dialog({
          id: REPO_DIALOG,
          title: "Config repo",
          body: input("slug", "Private config repo", { value: slug, hint: REPO_HINT }),
          action: REPO_PATH,
          fields: { back: "/settings/versions" },
          submit: "Save repo",
        })}`;
  return `<span><span class="k">config repo</span><code>${escapeHtml(slug)}</code>${change}</span>`;
}

/** Sends one Settings tab: the page head, the tabs, a warning while no config repo is named, then `body`. */
export function configTab(
  factory: FactoryPages,
  context: RouteContext,
  tab: ConfigTab,
  body: string,
  status = 200,
): void {
  const here = TABS.find(([name]) => name === tab)?.[1] ?? "/settings";
  // The same count as the sidebar's Settings badge: the proposals that wait for the owner.
  const waiting = context.store.value(
    "proposals",
    () => factory.store.draftProposals().length + (factory.scripts?.waiting().length ?? 0),
    0,
  );
  context.render(
    "Settings",
    `${tabs(
      TABS.map(([name, href, label]) => ({
        href,
        label,
        current: name === tab,
        ...(name === "versions" && waiting > 0 ? { count: waiting, you: true } : {}),
      })),
      "Settings sections",
    )}${repoWarning(factory, here)}${body}${UNCHANGED_SCRIPT_TAG}`,
    { section: "/settings", status },
  );
}

/** Sends a Config page that is not a tab: a drill-in, or an answer to an action that did not work. */
export function configPage(
  context: RouteContext,
  title: string,
  body: string,
  options: PageOptions = {},
): void {
  context.render(title, `${body}${UNCHANGED_SCRIPT_TAG}`, { section: "/settings", ...options });
}

/** Sends a page that says an action did not happen, with a way back. `backLabel` is escaped. */
export function refusal(
  context: RouteContext,
  status: number,
  title: string,
  reason: string,
  back: string,
  backLabel: string,
): void {
  configPage(
    context,
    title,
    `${callout("err", title, escapeHtml(reason))}<p><a href="${escapeHtml(back)}">${escapeHtml(backLabel)}</a></p>`,
    { status },
  );
}

/** An error callout that lists why a save was refused. `title` and `errors` are escaped. */
export function problems(title: string, errors: readonly string[] | undefined): string {
  if (errors === undefined || errors.length === 0) return "";
  const [first = ""] = errors;
  if (errors.length === 1) return callout("err", title, escapeHtml(first));
  return `<div class="box err" role="alert"><div class="box-title">${icon("x")}<span>${escapeHtml(title)}</span></div><ul>${errors.map((error) => `<li>${escapeHtml(error)}</li>`).join("")}</ul></div>`;
}

/**
 * The version a settings page shows and builds on, with the saved settings in place: while a
 * deploy runs or waits, the newest version it deploys, since that is what the host now holds,
 * else the version edits build on. Saving a version waits until the deploy ends.
 */
export function shownVersion(
  factory: Pick<FactoryPages, "store" | "deploys">,
): ConfigVersion | undefined {
  const deploying = factory.deploys?.newest();
  return factory.store.settings.withSettings(
    deploying === undefined ? factory.store.current() : factory.store.get(deploying),
  );
}

/** What a page's save notice calls the change, and what it does once deployed. */
export interface SavedChange {
  /** The notice's title, escaped. */
  title: string;
  /** A clause that starts in lower case and ends without a stop, such as "the policy applies to the next merge". Escaped. */
  effect: string;
}

/**
 * The callout a page shows after a save: one that created a version, from the
 * `saved` query the save redirects with, which says where that version's deploy
 * stands now, or one that changed nothing, from `unchanged`. `change` names the
 * change in place of a plain "Saved".
 */
export function savedNotice(
  url: URL,
  factory: Pick<FactoryPages, "store" | "deploys">,
  change?: SavedChange,
): string {
  const same = url.searchParams.get("unchanged") ?? "";
  if (same === "settings") {
    return callout("info", "Nothing to save", "The settings already hold what the form has.");
  }
  if (url.searchParams.get("applied") === "1") {
    const effect = change === undefined ? "" : ` ${escapeHtml(change.effect)}`;
    return callout(
      "info",
      change?.title ?? "Saved",
      `Saved and applied at once, with no version to deploy${effect === "" ? "" : `:${effect}`}. <a href="/settings/changes">See the log of changes</a>.`,
    );
  }
  if (/^\d{1,9}$/.test(same)) {
    return callout(
      "info",
      "Nothing to save",
      `The config is the same as version ${same}. No version was created.`,
    );
  }
  const id = url.searchParams.get("saved") ?? "";
  if (!/^\d{1,9}$/.test(id)) return "";
  const version = Number(id);
  const title = change?.title ?? "Saved";
  const link = `<a href="/settings/versions/${id}">`;
  const effect = (deployed: boolean): string => {
    if (change === undefined) return "";
    const text = escapeHtml(change.effect);
    return deployed
      ? ` ${text.charAt(0).toUpperCase()}${text.slice(1)}.`
      : ` Once it is deployed, ${text}.`;
  };
  if (factory.deploys?.has(version) === true) {
    return callout(
      "info",
      title,
      `Version ${id} is saved and deploying.${effect(false)} The sidebar shows how the deploy ends. ${link}See what changed</a>.`,
    );
  }
  const last = factory.deploys?.status().last;
  if (last?.version === version && last.outcome === "failed") {
    return callout(
      "err",
      "Deploy failed",
      `Version ${id} is saved, but its deploy failed. The service log has the error. ${link}Open the version</a> to deploy it again.`,
    );
  }
  if (last?.version === version && last.outcome === "hermes-failed") {
    return callout(
      "warn",
      title,
      `Version ${id} is saved and deployed, but not applied to the factory Hermes root.${effect(true)} The service log has the error. ${link}Open the version</a> to deploy it again.`,
    );
  }
  let state;
  try {
    ({ state } = factory.store.get(version));
  } catch {
    return "";
  }
  const deployed = state === "deployed";
  return callout(
    "info",
    title,
    `Version ${id} is saved${deployed ? " and deployed" : ""}.${effect(deployed)} ${link}See what changed</a>.`,
  );
}

/** The Deploy now choice, ticked unless a refused form came back without it. */
export function deployChoice(submitted: URLSearchParams | undefined): string {
  return checkbox("deploy", "Deploy now", {
    value: "on",
    checked: submitted === undefined || submitted.get("deploy") === "on",
  });
}

/**
 * The attributes that keep a save button off until its form differs from the
 * page as rendered. A form that came back refused already holds the owner's
 * edit, which the page cannot tell from the version, so it gets none.
 */
export function unchangedAttributes(
  base: ConfigVersion,
  submitted: URLSearchParams | undefined,
): string {
  if (submitted !== undefined) return "";
  return ` data-unchanged="Nothing to save: this is the same as version ${String(base.id)}." data-unchanged-ignore="deploy message"`;
}

/**
 * The one save bar of a page that saves a config version: what is unsaved, which the page's
 * script fills in, the Deploy now choice, Discard, and the button. It sticks to the foot of the
 * window. While a deploy runs or waits, the button is off and the bar gives the save hold
 * instead. `label` and `hint` are escaped.
 */
export function configSaveBar(options: {
  label: string;
  hold: string | undefined;
  deploy: string;
  hint?: string;
  attributes?: string;
  /** The What changed field's value, which becomes the version's message; no field when absent. */
  message?: string;
}): string {
  const { label, hold } = options;
  const button =
    hold === undefined
      ? `<button type="submit" class="primary"${options.attributes ?? ""}>${escapeHtml(label)}</button>`
      : `<button type="submit" class="primary" disabled title="${escapeHtml(hold)}">${escapeHtml(label)}</button>`;
  const status = escapeHtml(hold ?? options.hint ?? "");
  const message =
    options.message === undefined
      ? ""
      : `<label class="message"><span>What changed</span><input type="text" name="message" value="${escapeHtml(options.message)}"></label>`;
  return `<div class="savebar sticky"><span class="grow" data-unsaved role="status">${status}</span>${message}${options.deploy}<button type="reset" class="link">Discard</button>${button}</div>`;
}

/**
 * The save bar of a form that saves a config version built from `base`. Its button names the
 * version the save creates and the one it builds on, and `message` adds the What changed field.
 * `fresh` is false for a form whose rendered
 * values already differ from `base`, such as a new skill file, which saving creates.
 */
export function versionSaveBar(
  factory: Pick<FactoryPages, "deploys" | "store">,
  base: ConfigVersion,
  submitted: URLSearchParams | undefined,
  options: { fresh?: boolean; message?: string } = {},
): string {
  return configSaveBar({
    label: `Save as v${String(factory.store.nextId())} on v${String(base.id)}`,
    hold: saveHold(factory.deploys),
    deploy: deployChoice(submitted),
    attributes: options.fresh === false ? "" : unchangedAttributes(base, submitted),
    ...(options.message === undefined ? {} : { message: options.message }),
  });
}

/**
 * The save bar of a form that saves only settings. They apply at once, so it has no Deploy now
 * choice, and a deploy under way does not hold it.
 */
export function settingsSaveBar(submitted: URLSearchParams | undefined): string {
  return configSaveBar({
    label: "Save",
    hold: undefined,
    deploy: "",
    hint: AT_ONCE,
    attributes:
      submitted === undefined
        ? ' data-unchanged="Nothing to save: the form holds the settings as they are."'
        : "",
  });
}

/**
 * The save bar of a form that saves settings and part of the versioned config. The settings apply
 * at once whatever a deploy does; a change to the versioned part saves a version, which Deploy now
 * deploys and a deploy under way refuses with the save hold. The hint says which part is versioned.
 */
export function mixedSaveBar(
  base: ConfigVersion,
  submitted: URLSearchParams | undefined,
  hint: string,
): string {
  return configSaveBar({
    label: "Save",
    hold: undefined,
    deploy: deployChoice(submitted),
    hint,
    attributes: unchangedAttributes(base, submitted),
  });
}

/** A form field's text with the line ends a browser sends turned back into plain newlines. */
export function formText(form: URLSearchParams, name: string): string {
  return (form.get(name) ?? "").replace(/\r\n?/g, "\n");
}

/**
 * The hidden fields that name what a form was built from: the version, and the newest saved
 * setting change, so a save can refuse a form the config changed under.
 */
export function baseFields(factory: Pick<FactoryPages, "store">, base: ConfigVersion): string {
  return `<input type="hidden" name="parentId" value="${String(base.id)}"><input type="hidden" name="settingsId" value="${String(factory.store.settings.stamp())}">`;
}

/**
 * Whether a form was built from its base version and from the settings as they are now. A form without the
 * settings field, such as one that saves only versioned config, is checked on its version alone.
 */
export function isFresh(
  factory: Pick<FactoryPages, "store">,
  base: ConfigVersion | undefined,
  form: URLSearchParams,
): boolean {
  const settings = form.get("settingsId");
  return (
    base !== undefined &&
    String(base.id) === (form.get("parentId") ?? "") &&
    (settings === null || settings === String(factory.store.settings.stamp()))
  );
}

/** The version a form was built from, when it is still the one the page shows. */
export function baseOf(factory: FactoryPages, form: URLSearchParams): ConfigVersion | undefined {
  const base = shownVersion(factory);
  return isFresh(factory, base, form) ? base : undefined;
}

interface Save {
  document: FactoryConfig;
  message: string;
  base: ConfigVersion;
  form: URLSearchParams;
  /** Where to go once a deploy is under way; the version's number is added as `saved`. */
  saved: string;
}

/**
 * A form's config with the versioned skills of each project its base version holds but the
 * projects setting hides, such as a removed project, so comparing or saving it keeps them.
 */
function withHiddenSkills(factory: FactoryPages, save: Save): FactoryConfig {
  const versioned = factory.store.get(save.base.id).document.projects;
  const hidden = Object.entries(versioned).filter(
    ([repo, project]) =>
      !Object.hasOwn(save.document.projects, repo) && project.skills !== undefined,
  );
  if (hidden.length === 0) return save.document;
  const document = structuredClone(save.document);
  for (const [repo, project] of hidden) {
    // A skill the form deletes leaves the hidden project too, as it leaves every shown one.
    const skills = (project.skills ?? []).filter((skill) => Object.hasOwn(document.skills, skill));
    Object.defineProperty(document.projects, repo, {
      value: { ...project, skills },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return document;
}

/**
 * Saves `document` as a version, starts its deploy in the background when the
 * form asks, and redirects at once: to `saved` once a deploy is under way, else
 * to the version's page, which says what is left to do. A document the same as
 * its base creates no version and goes back to `saved` with `unchanged`.
 * Returns the reasons instead when the config refuses the document.
 */
export function saveVersion(
  factory: FactoryPages,
  context: RouteContext,
  posted: Save,
): string[] | undefined {
  const save = { ...posted, document: withHiddenSkills(factory, posted) };
  // A form posted without the page's script, or twice, would otherwise save a version with no changes.
  if (factory.store.isSameAs(save.base.id, save.document)) {
    redirect(
      context.response,
      `${save.saved}${save.saved.includes("?") ? "&" : "?"}unchanged=${String(save.base.id)}`,
    );
    return undefined;
  }
  let published;
  try {
    published = publishVersion({
      store: factory.store,
      deploys: factory.deploys,
      document: save.document,
      message: save.message,
      parentId: save.base.id,
      deployNow: save.form.get("deploy") === "on",
    });
  } catch (error) {
    if (error instanceof ConfigValidationError) return error.problems;
    if (error instanceof Error) return [error.message];
    throw error;
  }
  const page = `/settings/versions/${String(published.id)}`;
  if (published.state !== "deploying") redirect(context.response, page);
  else {
    redirect(
      context.response,
      `${save.saved}${save.saved.includes("?") ? "&" : "?"}saved=${String(published.id)}`,
    );
  }
  return undefined;
}

/**
 * Saves a form's config built on its base version with the saved settings in place: each setting it changes
 * applies at once, and a change to the versioned config saves a version as a versioned save does.
 * With no version to save, it redirects to the saved page, saying the settings applied or
 * that nothing changed. Returns the reasons instead when the config refuses the change, or when the
 * versioned part changed while a deploy holds saving, and then saves nothing.
 */
export function saveConfig(
  factory: FactoryPages,
  context: RouteContext,
  save: Save,
): string[] | undefined {
  try {
    validateConfig(normalizeConfig(structuredClone(save.document)));
  } catch (error) {
    if (error instanceof ConfigValidationError) return error.problems;
    throw error;
  }
  const versioned = !factory.store.isSameAs(save.base.id, withHiddenSkills(factory, save));
  const hold = versioned ? saveHold(factory.deploys) : undefined;
  if (hold !== undefined) return [hold];
  let keys: string[];
  try {
    keys = factory.store.settings.saveFrom({ config: save.document, author: "dashboard" });
  } catch (error) {
    if (error instanceof SettingValidationError) return error.problems;
    throw error;
  }
  if (versioned) return saveVersion(factory, context, save);
  const join = save.saved.includes("?") ? "&" : "?";
  redirect(
    context.response,
    `${save.saved}${join}${keys.length === 0 ? "unchanged=settings" : "applied=1"}`,
  );
  return undefined;
}

/** Names the config repo, from the form above the tabs. */
export function configRepoRoutes(factory: FactoryPages): Route[] {
  return [
    {
      method: "POST",
      path: /^\/settings\/repo$/,
      handle: async (context) => {
        const form = await context.form();
        if (form === undefined) return;
        const slug = form.get("slug")?.trim() ?? "";
        const back = backTo(form.get("back"), "/settings");
        if (factory.setConfigRepo === undefined || !REPO.test(slug)) {
          refusal(
            context,
            400,
            "Config repo not saved",
            "Name the repo as owner/name.",
            back,
            "Back to Config",
          );
          return;
        }
        factory.setConfigRepo(slug);
        redirect(context.response, back);
      },
    },
  ];
}
