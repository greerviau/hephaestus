import { here, read, type FactoryPages } from "./factory.js";
import { PROJECT_FILTER_PATH, backTo, type Shell, type ShellHold } from "./html.js";
import { cookie, redirect, type Route, type ShellSource } from "./http.js";
import { ownerCounts, ownerItems, ownerSources } from "./needs-owner.js";
import { setupPending } from "./setup.js";
import { THEME_COOKIE, THEME_PATH, parseTheme, themeOf } from "./theme.js";

export const PROJECT_COOKIE = "hephaestus_project";
/** A year: the pickers are standing preferences, and a stale one is ignored anyway. */
const PROJECT_COOKIE_SECONDS = 365 * 24 * 60 * 60;

function factoryProjects(factory: Pick<FactoryPages, "store">): string[] {
  const version = read("projects", () => factory.store.settings.current());
  return version.ok ? Object.keys(version.value?.document.projects ?? {}).sort() : [];
}

/**
 * The project the picker's cookie names, or undefined for all projects.
 * Home, Work, Activity, and Analytics filter by it. A cookie that names a
 * repo that is not a factory project now is ignored.
 */
function chosen(raw: string | undefined, projects: readonly string[]): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  let repo: string;
  try {
    repo = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  return projects.includes(repo) ? repo : undefined;
}

/**
 * The holds the sidebar names: each account or sign-in whose new threads a
 * usage reserve holds, with the reset that lifts it.
 */
function shellHolds(factory: Pick<FactoryPages, "usage">): ShellHold[] | undefined {
  const usage = factory.usage;
  if (usage === undefined) return undefined;
  const holds = read("usage holds", () => usage.holds());
  if (!holds.ok) return undefined;
  return holds.value.map((hold) => ({
    subject: hold.subject,
    until: hold.resetsAt ?? undefined,
  }));
}

/** Reads what the sidebar shows for a request; the server calls it once per page. */
export function shellSource(factory: FactoryPages): ShellSource {
  return (request, url): Shell => {
    const paused = read("the pause switch", () => factory.pipeline.pause.paused());
    const running = read("running threads", () => factory.pipeline.runningThreads());
    const projects = factoryProjects(factory);
    const project = chosen(cookie(request, PROJECT_COOKIE), projects);
    const sources = ownerSources(
      factory,
      project,
      factory.environments.latest?.()?.environments ?? [],
    );
    const needs = ownerItems(sources, (factory.now ?? Date.now)());
    const version = factory.version?.();
    const { updating: locked } = factory;
    const status =
      locked === undefined || (version?.behind ?? 0) === 0
        ? undefined
        : read("the update lock", locked);
    const updating = status?.ok === true ? status.value : undefined;
    const deploys = factory.deploys?.status();
    const holds = shellHolds(factory);
    return {
      paused: paused.ok ? paused.value : undefined,
      runningThreads: running.ok ? running.value : undefined,
      counts: ownerCounts(needs),
      projects,
      project,
      theme: themeOf(request),
      setup: setupPending(factory, sources.workers.ok ? sources.workers.value : []),
      ...(holds === undefined || holds.length === 0 ? {} : { holds }),
      ...(version === undefined
        ? {}
        : {
            version: {
              ...version,
              updatable: factory.updater !== undefined,
              ...(updating === undefined ? {} : { updating }),
            },
          }),
      ...(deploys === undefined || (deploys.running === undefined && deploys.last === undefined)
        ? {}
        : { deploys }),
      // A page a form posted to has no address to come back to.
      back: request.method === "GET" ? here(url) : undefined,
    };
  };
}

/**
 * Addresses of pages that moved, which alerts, bookmarks, and chat messages
 * may still link: each answers a GET with a redirect to the page's new
 * address, query string kept.
 */
const MOVED: readonly [RegExp, string][] = [
  [/^\/config(\/.*)?$/, "/settings"],
  [/^\/chat(\/.*)?$/, "/settings/chat"],
  [/^\/workers(\/.*)?$/, "/machines"],
  [/^\/proposals(\/.*)?$/, "/settings/versions"],
];

export function movedRoutes(): Route[] {
  return MOVED.map(([path, to]) => ({
    method: "GET",
    path,
    handle: ({ params, url, response }) => {
      redirect(response, `${to}${params[0] ?? ""}${url.search}`);
    },
  }));
}

/**
 * The project and theme pickers: each sets or clears its cookie, then
 * returns to the page. Auto clears the theme cookie, since no cookie
 * already means Auto.
 */
export function shellRoutes(factory: Pick<FactoryPages, "store">): Route[] {
  return [
    {
      method: "POST",
      path: new RegExp(`^${PROJECT_FILTER_PATH}$`),
      handle: async ({ form, response }) => {
        const fields = await form();
        if (fields === undefined) return;
        const repo = fields.get("project") ?? "";
        const known = repo !== "" && factoryProjects(factory).includes(repo);
        response.setHeader(
          "set-cookie",
          known
            ? `${PROJECT_COOKIE}=${encodeURIComponent(repo)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${String(PROJECT_COOKIE_SECONDS)}`
            : `${PROJECT_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
        );
        redirect(response, backTo(fields.get("back"), "/"));
      },
    },
    {
      method: "POST",
      path: new RegExp(`^${THEME_PATH}$`),
      handle: async ({ form, response }) => {
        const fields = await form();
        if (fields === undefined) return;
        const theme = parseTheme(fields.get("theme"));
        response.setHeader(
          "set-cookie",
          theme === "system"
            ? `${THEME_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
            : `${THEME_COOKIE}=${theme}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${String(PROJECT_COOKIE_SECONDS)}`,
        );
        redirect(response, backTo(fields.get("back"), "/"));
      },
    },
  ];
}
