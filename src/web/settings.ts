import { ConfigValidationError, type FactoryConfig } from "../config/document.js";
import { agentsRoutes } from "./agents.js";
import { codingModelsRoutes } from "./coding-models.js";
import {
  STALE,
  baseFields,
  baseOf,
  configRepoRoutes,
  configSaveBar,
  configTab,
  mixedSaveBar,
  problems,
  saveConfig,
  savedNotice,
  shownVersion,
  unchangedAttributes,
} from "./config-page.js";
import { versionedConfig } from "../config/settings.js";
import { applyLimitsAndSchedules, factoryFields } from "./factory-settings.js";
import { hostTimeZone } from "../factory/reports.js";
import { OVERRIDES_SCRIPT_TAG } from "./overrides.js";
import { zoneOf } from "./times.js";
import { applyResearch, researchFields } from "./research-settings.js";
import {
  applyMetrics,
  applyResourceAlerts,
  metricsFields,
  resourceAlertFields,
} from "./resource-alert-settings.js";
import { accountFields, applyAccounts } from "./account-settings.js";
import { read, type FactoryPages } from "./factory.js";
import { empty, escapeHtml, gridRowList, when } from "./html.js";
import { MAX_FORM_BYTES, redirect, type Route, type RouteContext } from "./http.js";
import { modelRoutes } from "./model.js";
import { scriptRoutes } from "./script-pages.js";
import { versionRoutes } from "./version-pages.js";
import type { WorkerView } from "../workers/manager.js";

export type { Deploy } from "./versions.js";

/** What a refused JSON edit comes back with, so the owner can correct it. */
interface Draft {
  text: string;
  parentId: string;
  message: string;
  errors: string[];
}

const FACTORY_SAVED = {
  title: "Saved",
  effect:
    "the limits, accounts, reserves, triage, research, alerts, and samples apply from the next check",
};

/**
 * The Settings page: the factory's settings by tab. A setting applies at once when saved; a
 * change to skills, roles, instructions, or schedules saves a config version.
 */
export function configRoutes(factory: FactoryPages): Route[] {
  const { store } = factory;
  return [
    {
      method: "GET",
      path: /^\/settings$/,
      handle: (context) => {
        factoryTab(context);
      },
    },
    { method: "POST", path: /^\/settings\/factory$/, handle: (context) => saveFactory(context) },
    {
      method: "GET",
      path: /^\/settings\/json$/,
      handle: (context) => {
        jsonTab(context);
      },
    },
    { method: "POST", path: /^\/settings\/json$/, handle: (context) => saveJson(context) },
    {
      method: "GET",
      path: /^\/settings\/changes$/,
      handle: (context) => {
        changesTab(context);
      },
    },
    ...configRepoRoutes(factory),
    ...codingModelsRoutes(factory),
    ...modelRoutes(factory),
    ...agentsRoutes(factory),
    ...versionRoutes(factory),
    ...scriptRoutes(factory),
  ];

  /** The workers whose reserves the Factory tab offers; none when they cannot be read. */
  function workers(): WorkerView[] {
    const views = read("workers", () => factory.workers?.views() ?? []);
    return views.ok ? views.value : [];
  }

  function factoryTab(context: RouteContext, errors?: string[], submitted?: URLSearchParams): void {
    const current = shownVersion(factory);
    const body =
      current === undefined
        ? empty("No config version yet.")
        : `${savedNotice(context.url, factory, FACTORY_SAVED)}${problems("Not saved", errors)}<form method="post" action="/settings/factory">${baseFields(factory, current)}${factoryFields(
            {
              config: current.document,
              submitted,
              workers: workers(),
              zones: {
                host: hostTimeZone(),
                viewer: zoneOf(context.request),
                now: (factory.now ?? Date.now)(),
              },
              accounts: accountFields(current.document, submitted),
              research: researchFields(current.document, submitted),
              alerts: `${resourceAlertFields(current.document, submitted)}${metricsFields(current.document, submitted)}`,
            },
          )}${mixedSaveBar(current, submitted, "Settings apply at once. A schedule change saves a version.")}</form>${OVERRIDES_SCRIPT_TAG}`;
    configTab(factory, context, "factory", body, errors === undefined ? 200 : 400);
  }

  async function saveFactory(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const base = baseOf(factory, form);
    if (base === undefined) {
      factoryTab(context, [STALE]);
      return;
    }
    const applied = applyLimitsAndSchedules(base.document, form, workers());
    applyResearch(applied.config, form, applied.errors);
    applyResourceAlerts(applied.config, form, applied.errors);
    applyMetrics(applied.config, form, applied.errors);
    applyAccounts(applied.config, form, applied.errors);
    const errors =
      applied.errors.length > 0
        ? applied.errors
        : saveConfig(factory, context, {
            document: applied.config,
            message: "Change the scheduled jobs",
            base,
            form,
            saved: "/settings",
          });
    if (errors !== undefined) factoryTab(context, errors, form);
  }

  /** The log of settings saved at once, newest first, with who saved each and its values. */
  function changesTab(context: RouteContext): void {
    const changes = context.store.read("setting changes", () =>
      store.settings.changes({ limit: CHANGES_SHOWN }),
    );
    const now = (factory.now ?? Date.now)();
    const body = !changes.ok
      ? context.store.banner
      : changes.value.length === 0
        ? empty("No setting saved yet. Settings saved on these tabs, or agreed in chat, show here.")
        : gridRowList(
            [
              { label: "When" },
              { label: "Setting" },
              { label: "From" },
              { label: "Before" },
              { label: "After" },
            ],
            changes.value.map((change) => ({
              cells: [
                when(change.changedAt, now),
                `<code>${escapeHtml(change.key)}</code>`,
                change.author === "chat" ? "Chat" : "Dashboard",
                changeValue(change.before),
                changeValue(change.after),
              ],
            })),
            "140px 220px 96px minmax(0, 1fr) minmax(0, 1fr)",
          );
    configTab(
      factory,
      context,
      "changes",
      `<div class="facts"><span class="muted">Settings apply at once when saved, with no version. The newest ${String(CHANGES_SHOWN)} saves.</span></div>${body}`,
    );
  }

  function jsonTab(context: RouteContext, draft?: Draft): void {
    const current = shownVersion(factory);
    // A refused edit keeps the version it was built from, so retrying cannot change its base.
    const parentId = draft?.parentId ?? (current === undefined ? "" : String(current.id));
    const text = draft?.text ?? editorText(versionedConfig(current?.document ?? {}));
    const base = parentId === "" ? "none" : `v${escapeHtml(parentId)}`;
    const bar = configSaveBar({
      label: "Save as a draft",
      hold: undefined,
      deploy: "",
      message: draft?.message ?? "",
      attributes:
        current === undefined || draft !== undefined ? "" : unchangedAttributes(current, undefined),
    });
    configTab(
      factory,
      context,
      "json",
      `${savedNotice(context.url, factory)}${problems("The draft was not saved", draft?.errors)}<form class="form wide" method="post" action="/settings/json"><div class="facts"><span class="muted">The whole versioned config, for changes the other tabs do not cover. Saves a draft built on ${base}. The settings the other tabs save at once, such as limits, models, and projects, are not part of it.</span></div><input type="hidden" name="parentId" value="${escapeHtml(parentId)}"><textarea id="document" class="config" name="document" spellcheck="false" aria-label="Config">${escapeHtml(text)}</textarea>${bar}</form>`,
      draft === undefined ? 200 : 400,
    );
  }

  async function saveJson(context: RouteContext): Promise<void> {
    const form = await context.form();
    if (form === undefined) return;
    const text = form.get("document") ?? "";
    const parent = form.get("parentId") ?? "";
    const message = form.get("message") ?? "";
    const refuse = (errors: string[]): void => {
      jsonTab(context, { text, parentId: parent, message, errors });
    };
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (error) {
      refuse([`The config is not valid JSON: ${String(error)}`]);
      return;
    }
    try {
      // Key order and spacing alone are no change, so they create no draft.
      if (parent !== "" && store.isSameAs(Number(parent), document)) {
        redirect(context.response, `/settings/json?unchanged=${String(Number(parent))}`);
        return;
      }
      const version = store.createVersion({
        document: document as FactoryConfig,
        author: "owner",
        message,
        ...(parent === "" ? {} : { parentId: Number(parent) }),
      });
      redirect(context.response, `/settings/versions/${String(version.id)}`);
    } catch (error) {
      if (error instanceof ConfigValidationError) refuse(error.problems);
      else if (error instanceof Error) refuse([error.message]);
      else throw error;
    }
  }
}

/** The Changes tab's longest list of saved settings, newest first. */
const CHANGES_SHOWN = 100;

/** One side of a logged change, as short JSON; a setting that had no value reads as none. */
function changeValue(value: unknown): string {
  if (value === undefined) return '<span class="muted">none</span>';
  const text = JSON.stringify(value);
  return `<code>${escapeHtml(text.length > 200 ? `${text.slice(0, 197)}...` : text)}</code>`;
}

/** Pretty JSON for the editor, or compact JSON when pretty JSON could exceed the form limit. */
function editorText(document: unknown): string {
  const pretty = JSON.stringify(document, null, 2);
  return 3 * Buffer.byteLength(pretty) + 64 * 1024 <= MAX_FORM_BYTES
    ? pretty
    : JSON.stringify(document);
}
