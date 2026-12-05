import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../../src/config/document.js";
import { ProjectIssues, type IssueApi } from "../../src/factory/issue-tools.js";
import { ProjectPulls, type PrApi } from "../../src/factory/pr-tools.js";
import { ProjectCode, type ProjectCodeSource } from "../../src/factory/project-code.js";
import { ProjectContext, type ProjectDocsSource } from "../../src/factory/project-context.js";
import { FactoryProjects, NotAFactoryProjectError } from "../../src/factory/projects.js";

const PROJECT: ProjectConfig = { policy: { preset: "standard", overrides: {} } };

type GitHubReads = IssueApi & PrApi & ProjectDocsSource & ProjectCodeSource;

/** A GitHub API that fails the test when any method is called. */
function untouched(): GitHubReads & { calls: string[] } {
  const calls: string[] = [];
  return new Proxy(
    { calls },
    {
      get: (target, name) =>
        name === "calls"
          ? target.calls
          : (...args: unknown[]) => {
              calls.push(`${String(name)} ${JSON.stringify(args)}`);
              return Promise.reject(new Error("GitHub was called"));
            },
    },
  ) as GitHubReads & { calls: string[] };
}

describe("FactoryProjects", () => {
  it("gives the config's spelling of a repo matched without regard to case", () => {
    const projects = new FactoryProjects(() => ({ "Octo/App": PROJECT, "octo/site": PROJECT }));
    expect(projects.resolve("Octo/App")).toBe("Octo/App");
    expect(projects.resolve("octo/app")).toBe("Octo/App");
    expect(projects.resolve("OCTO/SITE")).toBe("octo/site");
    expect(projects.names()).toEqual(["Octo/App", "octo/site"]);
  });

  it("reads the config on each call, so a deploy reaches it", () => {
    let deployed: Record<string, ProjectConfig> = { "octo/app": PROJECT };
    const projects = new FactoryProjects(() => deployed);
    expect(projects.resolve("octo/app")).toBe("octo/app");
    deployed = { "octo/site": PROJECT };
    expect(() => projects.resolve("octo/app")).toThrow(NotAFactoryProjectError);
    expect(projects.names()).toEqual(["octo/site"]);
  });

  it("knows no project when no config is deployed", () => {
    const projects = new FactoryProjects(() => undefined);
    expect(projects.names()).toEqual([]);
    expect(() => projects.resolve("octo/app")).toThrow(
      new NotAFactoryProjectError("octo/app").message,
    );
  });

  it("gives every project reader the same refusal for a repo outside the config, before reading anything", async () => {
    const projects = new FactoryProjects(() => ({ "octo/app": PROJECT }));
    const github = untouched();
    const issues = new ProjectIssues(github, projects);
    const pulls = new ProjectPulls(github, projects);
    const context = new ProjectContext(github, projects);
    const reader = new ProjectCode(github, projects);
    const reads: [string, () => Promise<unknown>][] = [
      ["list_issues", () => issues.list("other/thing", undefined)],
      ["read_pull_request", () => pulls.read("other/thing", 1)],
      ["list_project_files", () => reader.list("other/thing")],
      ["read_project_file", () => reader.read("other/thing", "README.md")],
      ["search_project_code", () => reader.search("other/thing", "merge")],
      ["get_project_context", () => context.summaries("other/thing")],
    ];
    for (const [name, read] of reads) {
      const refused = await read().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused, name).toBeInstanceOf(NotAFactoryProjectError);
      expect((refused as Error).message, name).toBe("other/thing is not a factory project.");
    }
    expect(github.calls).toEqual([]);
  });

  it("refuses a repo outside the config before saying GitHub is not available", async () => {
    const projects = new FactoryProjects(() => ({ "octo/app": PROJECT }));
    await expect(
      new ProjectIssues(undefined, projects).list("other/thing", undefined),
    ).rejects.toThrow(NotAFactoryProjectError);
    await expect(new ProjectPulls(undefined, projects).read("other/thing", 1)).rejects.toThrow(
      NotAFactoryProjectError,
    );
    await expect(new ProjectIssues(undefined, projects).read("octo/app", 1)).rejects.toThrow(
      "GitHub is not available.",
    );
  });
});

/** Projects whose one repo answers to an alias the config does not hold. */
class AliasedProjects extends FactoryProjects {
  readonly resolved: string[] = [];

  constructor() {
    super(() => ({}));
  }

  override names(): string[] {
    return ["Octo/Real"];
  }

  override resolve(repo: string): string {
    this.resolved.push(repo);
    if (repo !== "alias/repo") throw new NotAFactoryProjectError(repo);
    return "Octo/Real";
  }
}

describe("the project readers", () => {
  it("resolve each repo through FactoryProjects and read GitHub under the spelling it gives", async () => {
    const projects = new AliasedProjects();
    const github = untouched();
    const issues = new ProjectIssues(github, projects);
    const pulls = new ProjectPulls(github, projects);
    const context = new ProjectContext(github, projects);
    const code = new ProjectCode(github, projects);
    const reads: [string, () => Promise<unknown>][] = [
      ["list_issues", () => issues.list("alias/repo", undefined)],
      ["read_issue", () => issues.read("alias/repo", 1)],
      ["read_pull_request", () => pulls.read("alias/repo", 1)],
      ["list_project_files", () => code.list("alias/repo")],
      ["read_project_file", () => code.read("alias/repo", "README.md")],
      ["search_project_code", () => code.search("alias/repo", "merge")],
      ["get_project_context", () => context.summaries("alias/repo")],
      ["get_project_context for a doc", () => context.doc("alias/repo", "docs/a.md")],
    ];
    for (const [name, read] of reads) {
      const before = github.calls.length;
      const refused = await read().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused, name).not.toBeInstanceOf(NotAFactoryProjectError);
      const made = github.calls.slice(before);
      expect(made.length, name).toBeGreaterThan(0);
      for (const call of made) expect(call, name).toMatch(/^\w+ \["Octo\/Real"/);
    }
    expect(projects.resolved).toEqual(reads.map(() => "alias/repo"));
  });

  it("list every project FactoryProjects names when no repo is given", async () => {
    const github = untouched();
    const summaries = await new ProjectContext(github, new AliasedProjects()).summaries();
    expect(summaries.map((summary) => summary.repo)).toEqual(["Octo/Real"]);
  });
});
