import {
  DEFAULT_FACTORY,
  type BackupModelChoice,
  type FactorySettings,
  type JobModelChoice,
  type ModelChoice,
} from "./document.js";
import { PROVIDERS, type EffortProvider } from "./effort.js";

/** The factory's coding jobs. */
export type FactoryJob = "implement" | "review";

/** The slot in `FactorySettings.models` that holds each job's choice. */
export const JOB_SLOTS = { implement: "claude", review: "codex" } as const satisfies Record<
  FactoryJob,
  EffortProvider
>;

/** A job's model choice, without the provider it names or its backup. */
export function jobChoice(factory: Pick<FactorySettings, "models">, job: FactoryJob): ModelChoice {
  const choice: JobModelChoice = { ...factory.models[JOB_SLOTS[job]] };
  delete choice.provider;
  delete choice.backup;
  return choice;
}

/** The model a job moves to when its own is out of usage, if the config sets one. */
export function jobBackup(
  factory: Pick<FactorySettings, "models">,
  job: FactoryJob,
): BackupModelChoice | undefined {
  return factory.models[JOB_SLOTS[job]].backup;
}

/**
 * The provider a job runs on. A choice that names its provider runs there. One that names none
 * runs on the provider its slot is named after, unless `signedIn`, the providers a worker can
 * run, holds only the other one: a factory with one provider signed in runs both jobs on it.
 */
export function jobProvider(
  factory: Pick<FactorySettings, "models">,
  job: FactoryJob,
  signedIn?: readonly EffortProvider[],
): EffortProvider {
  const slot = JOB_SLOTS[job];
  const named = factory.models[slot].provider;
  if (named !== undefined) return named;
  const [only, ...rest] = signedIn ?? [];
  return only !== undefined && rest.length === 0 ? only : slot;
}

/** The providers the coding jobs use, in the order the Models page lists providers. */
export function providersInUse(factory: Pick<FactorySettings, "models">): EffortProvider[] {
  const used = new Set([jobProvider(factory, "implement"), jobProvider(factory, "review")]);
  return PROVIDERS.filter((provider) => used.has(provider));
}

/** The providers the owner chose for a job by name, which no sign-in changes. */
export function namedProviders(factory: Pick<FactorySettings, "models">): EffortProvider[] {
  const named = new Set(Object.values(JOB_SLOTS).map((slot) => factory.models[slot].provider));
  return PROVIDERS.filter((provider) => named.has(provider));
}

/**
 * The model a thread of `job` runs on `provider`. That is the job's own choice while its config
 * names that provider. A job that runs elsewhere, because only one provider is signed in or
 * because its task began on a provider the job no longer uses, takes the choice of the other job
 * on that provider, or the provider's default model, since its own is another provider's model.
 */
export function modelFor(
  factory: Pick<FactorySettings, "models">,
  job: FactoryJob,
  provider: EffortProvider,
): ModelChoice {
  const other: FactoryJob = job === "implement" ? "review" : "implement";
  for (const each of [job, other]) {
    if (jobProvider(factory, each) === provider) return jobChoice(factory, each);
  }
  return { model: DEFAULT_FACTORY.models[provider].model };
}
