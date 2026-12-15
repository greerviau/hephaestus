import { z } from "zod";
import { projectFor, projectKey, type ProjectConfig } from "../config/document.js";

/** The argument a project-scoped tool takes for its repo. */
export const repo = z.string().describe("owner/repo of a factory project");

export class NotAFactoryProjectError extends Error {
  constructor(repo: string) {
    super(`${repo} is not a factory project.`);
  }
}

/**
 * The factory's projects as the deployed config names them. A tool that reads or changes a repo
 * resolves it here first, so no repo outside the config is touched.
 */
export class FactoryProjects {
  constructor(private readonly projects: () => Record<string, ProjectConfig> | undefined) {}

  /** The config's spelling of every factory project; empty when no config is deployed. */
  names(): string[] {
    return Object.keys(this.projects() ?? {});
  }

  /** The repo's project config, matched without regard to case; undefined for any other repo. */
  project(repo: string): ProjectConfig | undefined {
    return projectFor(this.projects(), repo);
  }

  /** The config's spelling of the repo, matched without regard to case. */
  resolve(repo: string): string {
    const key = projectKey(this.projects(), repo);
    if (key === undefined) throw new NotAFactoryProjectError(repo);
    return key;
  }
}
