import { parseCron } from "../web/schedule-time.js";

/**
 * A project's design survey, as `projects.<repo>.survey` holds it: a read-only survey of the
 * project's default branch on a schedule, whose findings wait for the owner on Triage.
 */
export interface SurveyConfig {
  /** Absent or false keeps the survey off. */
  enabled?: boolean;
  /** A cron expression read on the Hephaestus host's clock, such as `0 3 * * 1`. */
  schedule?: string;
  /** The most issues one run files. */
  maxIssues?: number;
}

export type SurveySettings = Required<SurveyConfig>;

export const DEFAULT_SURVEY: SurveySettings = {
  enabled: false,
  schedule: "0 3 * * 1",
  maxIssues: 3,
};

/** The highest cap on issues per run the config accepts. */
export const MAX_SURVEY_ISSUES = 20;

/** A project's survey config with its defaults filled in. */
export function surveySettings(survey: SurveyConfig | undefined): SurveySettings {
  return { ...DEFAULT_SURVEY, ...survey };
}

/** What is wrong with `value` as the survey config at `path`; empty when nothing is. */
export function surveyProblems(path: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${path} must be an object`];
  }
  const survey = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(survey)) {
    if (!Object.hasOwn(DEFAULT_SURVEY, key))
      problems.push(`${path}.${key} is not a survey setting`);
  }
  if (survey.enabled !== undefined && typeof survey.enabled !== "boolean") {
    problems.push(`${path}.enabled must be true or false`);
  }
  if (
    survey.schedule !== undefined &&
    (typeof survey.schedule !== "string" || parseCron(survey.schedule) === undefined)
  ) {
    problems.push(`${path}.schedule must be a cron expression, such as 0 3 * * 1`);
  }
  const cap = survey.maxIssues;
  if (
    cap !== undefined &&
    (!Number.isInteger(cap) || (cap as number) < 1 || (cap as number) > MAX_SURVEY_ISSUES)
  ) {
    problems.push(
      `${path}.maxIssues must be a whole number from 1 to ${String(MAX_SURVEY_ISSUES)}`,
    );
  }
  return problems;
}
