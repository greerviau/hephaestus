import {
  AT_ONCE,
  STALE,
  baseFields,
  baseOf,
  configTab,
  problems,
  saveConfig,
  savedNotice,
  settingsSaveBar,
  shownVersion,
} from "./config-page.js";
import { ROLE_NAMES, ROLES } from "../config/document.js";
import { PROVIDERS, type EffortProvider } from "../config/effort.js";
import { applyCodingModels, codingModelsFields, unavailableProviders } from "./factory-settings.js";
import { read, type FactoryPages } from "./factory.js";
import { buttonLink, empty, escapeHtml, section, sentenceList, statusText } from "./html.js";
import { HTML, send, type Route, type RouteContext } from "./http.js";
import { LAZY_SCRIPT_TAG } from "./lazy.js";
import { OVERRIDES_SCRIPT_TAG } from "./overrides.js";
import { PROVIDER_CHOICE_SCRIPT_TAG } from "./provider-choice.js";
import {
  PLANNING_PATH,
  PLANNING_SUMMARY_PATH,
  cachedPlanningState,
  type PlanningState,
} from "./model.js";

const MODELS_SAVED = {
  title: "Models saved",
  effect: "the next thread of each job starts on them",
};

/** The Models tab: the planning and chat model in use, and a form for the models the coding jobs run. */
export function codingModelsRoutes(factory: FactoryPages): Route[] {
  return [
    {
      method: "GET",
      path: /^\/settings\/models$/,
      handle: (context) => {
        show(context);
      },
    },
    { method: "POST", path: /^\/settings\/models$/, handle: (context) => save(context) },
    {
      method: "GET",
      path: /^\/settings\/models\/planning\/summary$/,
      handle: async (context) => {
        const found = await cachedPlanningState(
          factory.model,
          (factory.now ?? Date.now)(),
          context.url.searchParams.get("refresh") === "1",
        );
        send(context.response, 200, HTML, planningAside(found));
      },
    },
  ];

  /** The providers no worker has signed in; none when the workers cannot be read. */
  function unavailable(): EffortProvider[] {
    const views = read("workers", () => factory.workers?.views() ?? []);
    return views.ok ? unavailableProviders(views.value) : [];
  }

  /**
   * The providers unavailable when the form was rendered, which the form carries, so a save
   * reads its rows as they were shown even if a provider signed in meanwhile. A form without
   * the field, such as one posted by a script, takes the workers as they are now.
   */
  function shownUnavailable(form: URLSearchParams | undefined): EffortProvider[] {
    const posted = form?.get("unavailable");
    if (posted === null || posted === undefined) return unavailable();
    return PROVIDERS.filter((provider) => posted.split(",").includes(provider));
  }

  function show(context: RouteContext, errors?: string[], submitted?: URLSearchParams): void {
    const current = shownVersion(factory);
    const shown = shownUnavailable(submitted);
    const coding =
      current === undefined
        ? empty("No config version yet.")
        : `${problems("Not saved", errors)}<form method="post" action="/settings/models">${baseFields(factory, current)}<input type="hidden" name="unavailable" value="${shown.join(",")}">${codingModelsFields(current.document, submitted, shown)}${settingsSaveBar(submitted)}</form>${PROVIDER_CHOICE_SCRIPT_TAG}${OVERRIDES_SCRIPT_TAG}`;
    configTab(
      factory,
      context,
      "models",
      `${savedNotice(context.url, factory, MODELS_SAVED)}${planning(factory)}${coding}${LAZY_SCRIPT_TAG}`,
      errors === undefined ? 200 : 400,
    );
  }

  async function save(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const base = baseOf(factory, form);
    if (base === undefined) {
      show(context, [STALE]);
      return;
    }
    const applied = applyCodingModels(base.document, form, shownUnavailable(form));
    const errors =
      applied.errors.length > 0
        ? applied.errors
        : saveConfig(factory, context, {
            document: applied.config,
            message: "Change the coding models",
            base,
            form,
            saved: "/settings/models",
          });
    if (errors !== undefined) show(context, errors, form);
  }
}

/**
 * The Planning and chat section. Reading the model asks Hermes, which is slow,
 * so the row renders at once and its right side loads after the page is up.
 * Without a ready Hermes there is nothing to wait for and the row says so now.
 */
function planning(factory: FactoryPages): string {
  const jobs = ROLE_NAMES.map((role) => ROLES[role].job);
  const listed = sentenceList(jobs);
  const sharedJobs = `${listed.charAt(0).toUpperCase()}${listed.slice(1)}`;
  const { model } = factory;
  const ready = model !== undefined && model.ready();
  const aside = ready
    ? `<div class="aside" data-lazy-url="${PLANNING_SUMMARY_PATH}" aria-busy="true"><span class="muted">Loading the model in use...</span><noscript>${buttonLink(PLANNING_PATH, "Open")}</noscript></div>`
    : `<div class="aside">${planningAside({ state: model === undefined ? "absent" : "not-ready" })}</div>`;
  return section({
    title: "Planning and chat",
    right: `<span class="r">on the host &middot; ${AT_ONCE.charAt(0).toLowerCase()}${AT_ONCE.slice(1, -1)}</span>`,
    body: `<ul class="rows"><li class="row job"><div class="main"><span class="title">${escapeHtml(sharedJobs)}</span><span class="subline">The model every agent on this host runs on; see <a href="/settings/agents">Agents</a>.</span></div>${aside}</li></ul>`,
  });
}

/** What the right side of the Planning and chat row says. */
function planningAside(found: PlanningState): string {
  let aside: string;
  if (found.state === "set") {
    const signedIn =
      found.signedIn === undefined
        ? ""
        : found.signedIn
          ? statusText("done", "Signed in")
          : statusText("you", "Not signed in");
    aside = `<span><strong>${escapeHtml(found.model)}</strong> <span class="muted">${escapeHtml(found.provider)}</span></span>${signedIn}${buttonLink(PLANNING_PATH, "Change")}`;
  } else if (found.state === "absent") {
    aside =
      '<span class="muted">This install has no factory Hermes, so there is no model to set.</span>';
  } else if (found.state === "not-ready") {
    aside = `${statusText("wait", "Not ready yet")}<span class="muted">Deploy a config version first.</span>`;
  } else if (found.state === "down") {
    aside = `${statusText("bad", "Hermes did not answer")}${buttonLink(PLANNING_PATH, "Open")}`;
  } else {
    aside = `${statusText("you", "Not set")}${buttonLink(PLANNING_PATH, "Set up", { variant: "primary" })}`;
  }
  // Those two answer without Hermes, so a refresh would change nothing.
  return found.state === "absent" || found.state === "not-ready"
    ? aside
    : `${aside}<button type="button" class="link" data-lazy-refresh>Refresh</button>`;
}
