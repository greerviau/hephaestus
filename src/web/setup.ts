import { PROVIDERS, PROVIDER_LABELS } from "../config/effort.js";
import { namedProviders } from "../config/jobs.js";
import type { InstanceState, Provider, WorkerView } from "../workers/manager.js";
import { read, type FactoryPages } from "./factory.js";
import { buttonLink, escapeHtml, icon } from "./html.js";

interface Step {
  title: string;
  done: boolean;
  /** What to do next. */
  next: string;
  /** The page where the step is done, and the text of the button to it. */
  href: string;
  link: string;
  /** Why the step cannot start yet: an earlier step it needs is open. */
  waits?: string | undefined;
}

/**
 * Whether an instance counts as signed in for setup. A check stopped by the
 * provider's usage limit says nothing about the sign-in, so the limit is not a
 * missing sign-in; Home names the limit on its own.
 */
function counted(state: InstanceState): boolean {
  return state === "signed-in" || state === "limited";
}

/**
 * The setup steps a new factory needs, in order, each with its state and
 * the page that finishes it. Undefined when the config could not be read.
 */
function setupSteps(factory: FactoryPages, workers: WorkerView[]): Step[] | undefined {
  const version = read("config", () => factory.store.settings.current());
  if (!version.ok) return undefined;
  const configRepo = factory.configRepo?.();
  const projects = Object.keys(version.value?.document.projects ?? {}).length;
  const enabled = workers.filter((worker) => worker.enabled);
  // Signed in is about the factory instances the coding jobs use, not readiness, which a routine
  // redeploy interrupts. A job left on its default follows the one provider a worker has signed
  // in, so a worker with any one provider working is signed in.
  const needed = (worker: WorkerView): Provider[] =>
    PROVIDERS.filter((provider) => Object.values(worker.jobs).includes(provider));
  const done = (worker: WorkerView): boolean =>
    PROVIDERS.some((provider) => counted(worker[provider])) &&
    needed(worker).every((provider) => counted(worker[provider]));
  const signedIn = enabled.filter(done);
  const waiting = enabled.find((worker) => !done(worker));
  const named = version.value === undefined ? [] : namedProviders(version.value.document.factory);
  const unsigned =
    waiting === undefined ? [] : needed(waiting).filter((provider) => !counted(waiting[provider]));
  // With nothing signed in, the providers jobs name are enough: a job left on its default
  // follows them once they sign in.
  const namedMissing = unsigned.filter((provider) => named.includes(provider));
  const missing =
    waiting !== undefined &&
    !PROVIDERS.some((provider) => counted(waiting[provider])) &&
    namedMissing.length > 0
      ? namedMissing
      : unsigned;
  // With nothing signed in and no job tied to a provider, either one is enough.
  const either = missing.length > 1 && named.length === 0;
  const model = factory.hermesModel?.();
  const repoNamed = configRepo !== undefined && configRepo !== "";
  return [
    {
      title: "Name the config repo",
      done: repoNamed,
      next: "A private repo for config versions. Created if missing.",
      href: "/settings/versions",
      link: "Name the repo",
    },
    {
      title: "Add a worker",
      done: enabled.length > 0,
      next: "Click Use as a worker on a linked machine.",
      href: "/machines",
      link: "Add a worker",
    },
    {
      title: "Sign the worker in",
      done: signedIn.length > 0,
      next:
        waiting?.blocker === undefined
          ? missing.length === 0
            ? // No worker yet, so nothing is missing on one: either provider will do.
              "Sign in Claude or Codex."
            : `Sign in ${missing.map((provider) => PROVIDER_LABELS[provider]).join(either ? " or " : " and ")}.`
          : `${waiting.label}: ${waiting.blocker}`,
      href: "/machines",
      link: "Sign in",
      waits: enabled.length === 0 ? "Add a worker first" : undefined,
    },
    {
      title: "Add a project",
      done: projects > 0,
      next: "Add a repo for the factory to work on.",
      href: "/projects",
      link: "Add project",
    },
    {
      title: "Deploy the config",
      done: version.value?.state === "deployed",
      next: "Approve and deploy a version, once a project is added.",
      href: "/settings/versions",
      link: "Review and deploy",
      waits: !repoNamed
        ? "Name the config repo first"
        : projects === 0
          ? "Add a project first"
          : undefined,
    },
    {
      title: "Give the factory a model",
      done: model !== undefined,
      next: "Pick a provider, sign in, and choose a model.",
      href: "/settings/models/planning",
      link: "Choose a model",
    },
  ];
}

/**
 * The setup section Home shows, alone, until every step is done: a check on
 * each done step, and one button on each open one, primary on the next step
 * and off, with its reason, on a step that waits for another. Undefined once
 * setup is complete, and when the config could not be read.
 */
export function setupChecklist(factory: FactoryPages, workers: WorkerView[]): string | undefined {
  const steps = setupSteps(factory, workers);
  if (steps === undefined || steps.every((step) => step.done)) return undefined;
  const next = steps.find((step) => !step.done && step.waits === undefined);
  const items = steps
    .map((step, index) => {
      const title = escapeHtml(step.title);
      if (step.done) {
        return `<li class="row done"><div class="main"><span class="title"><span class="st t-done">${icon("ok")}</span>${title}</span></div></li>`;
      }
      const button =
        step.waits !== undefined
          ? `<button type="button" disabled title="${escapeHtml(step.waits)}">${escapeHtml(step.link)}</button>`
          : buttonLink(step.href, step.link, step === next ? { variant: "primary" } : {});
      return `<li class="row"><div class="main"><span class="title${step === next ? "" : " muted"}">${String(index + 1)}. ${title}</span><span class="subline">${escapeHtml(step.next)}</span></div><div class="aside">${button}</div></li>`;
    })
    .join("");
  const done = steps.filter((step) => step.done).length;
  return `<section class="sec setup"><div class="sec-head"><h2>Set up the factory</h2><span class="r">${String(done)} of ${String(steps.length)} done</span></div><ul class="rows">${items}</ul><p class="sm muted">Optional: <a href="/settings/chat">connect a chat</a>.</p></section>`;
}

/** Whether a setup step is still open, which keeps Home on the checklist and the sidebar quiet. */
export function setupPending(factory: FactoryPages, workers: WorkerView[]): boolean {
  const steps = setupSteps(factory, workers);
  return steps !== undefined && steps.some((step) => !step.done);
}
