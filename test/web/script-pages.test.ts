import { afterEach, describe, expect, it } from "vitest";
import { ScriptProposals } from "../../src/factory/script-proposals.js";
import { PROJECT_COOKIE } from "../../src/web/shell.js";
import { sampleConfig } from "../config/fixtures.js";
import { NOW, ROLE_NAME, setUp, startDashboard, type Dashboard } from "./dashboard.js";

let dashboard: Dashboard | undefined;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

/** The badge on the sidebar link to `href`, or undefined when it has none. */
function badge(html: string, href: string): number | undefined {
  const link = new RegExp(`<a href="${href}"[^>]*><span class="lbl">[^<]*</span>(.*?)</a>`).exec(
    html,
  );
  const count = /<span class="count">(\d+)</.exec(link?.[1] ?? "");
  return count === null ? undefined : Number(count[1]);
}

/** A dashboard with a script proposal for octo/app that cites two tasks' threads. */
async function withScript(): Promise<{ d: Dashboard; id: number }> {
  const d = await startDashboard(setUp());
  dashboard = d;
  const { h } = d;
  const tasks = [7, 9].map(
    (issueNumber) => h.tasks.create({ repo: "octo/app", issueNumber, title: "t" }).id,
  );
  for (const id of tasks) {
    h.events.recordThread({
      environmentId: "w1",
      threadId: `impl-${String(id)}`,
      title: "Task",
      providerInstanceId: "hephaestus-claude",
      model: "m",
      configVersion: 1,
      taskId: String(id),
      kind: "implement",
    });
  }
  const proposal = new ScriptProposals({ ...h, now: () => new Date(NOW) }).propose({
    repo: "octo/app",
    title: "Add a script that checks <doc> links",
    message: "Engineers checked doc links by hand.",
    purpose: "Checks each relative link.",
    inputs: "None.",
    outputs: "The broken links.",
    path: "scripts/check-links.mjs",
    saves: "6 minutes a task.",
    checked: "package.json has no link check.",
    tasks,
    evidence: tasks.map((id) => ({ environment_id: "w1", thread_id: `impl-${String(id)}` })),
  });
  return { d, id: proposal.id };
}

describe("script proposal pages", () => {
  it("lists a waiting script on Versions and Home, and counts it on the Versions tab and in the badges", async () => {
    const { d, id } = await withScript();
    const versions = await d.get("/settings/versions");
    expect(versions.html).toContain("Waiting for you");
    expect(versions.html).toContain("Add a script that checks &lt;doc&gt; links");
    expect(versions.html).toContain(`href="/settings/scripts/${String(id)}"`);
    expect(versions.html).toContain("script for octo/app");
    expect(versions.html).toMatch(
      /<a href="\/settings\/versions" aria-current="page">Versions<span class="n you">1<\/span><\/a>/,
    );
    expect(badge(versions.html, "/settings")).toBe(1);
    expect(badge(versions.html, "/")).toBe(1);
    const home = await d.get("/");
    expect(home.html).toContain(`href="/settings/scripts/${String(id)}"`);
    expect(home.html).not.toContain("Nothing needs you");
  });

  it("leaves a script out of Home and the badges while another project is chosen", async () => {
    const { d, id } = await withScript();
    const document = sampleConfig();
    document.projects["octo/other"] = { policy: { preset: "standard", overrides: {} } };
    const version = d.store.createVersion({
      document,
      author: "t",
      message: "second",
      parentId: d.store.list()[0]?.id ?? 1,
    });
    d.store.approve(version.id);
    d.store.markDeployed(version.id);
    const page = async (path: string, repo: string): Promise<string> =>
      (
        await fetch(`${d.base}${path}`, {
          headers: { cookie: `${d.cookie}; ${PROJECT_COOKIE}=${encodeURIComponent(repo)}` },
        })
      ).text();
    const other = await page("/", "octo/other");
    expect(other).not.toContain(`href="/settings/scripts/${String(id)}"`);
    expect(badge(other, "/settings")).toBeUndefined();
    expect(badge(other, "/")).toBeUndefined();
    const own = await page("/", "octo/app");
    expect(own).toContain(`href="/settings/scripts/${String(id)}"`);
    expect(badge(own, "/settings")).toBe(1);
  });

  it("shows the issue approving files, and files nothing until the owner approves", async () => {
    const { d, id } = await withScript();
    const page = await d.get(`/settings/scripts/${String(id)}`);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Approve and file the issue");
    expect(page.html).toContain("scripts/check-links.mjs");
    expect(page.html).toContain("Evidence threads");
    expect(page.html).not.toMatch(ROLE_NAME);
    expect(d.h.github.writes).toEqual([]);

    const approved = await d.post(`/settings/scripts/${String(id)}/approve`);
    expect(approved.status).toBe(303);
    expect(d.h.github.writes).toEqual(["issue"]);
    const issue = d.h.intake.issues().find((each) => each.title.startsWith("Add a script"));
    expect(issue).toMatchObject({ repo: "octo/app", provenance: "factory", state: "admitted" });
    const filed = await d.get(`/settings/scripts/${String(id)}`);
    expect(filed.html).toContain("Issue filed");
    expect(filed.html).toContain(`octo/app#${String(issue?.number)}`);
    expect(filed.html).not.toContain("Approve and file the issue");
    expect((await d.get("/settings/versions")).html).not.toContain("script for octo/app");

    const again = await d.post(`/settings/scripts/${String(id)}/approve`);
    expect(again.status).toBe(409);
    expect(d.h.github.writes).toEqual(["issue"]);
  });

  it("rejects a script without filing anything", async () => {
    const { d, id } = await withScript();
    const rejected = await d.post(`/settings/scripts/${String(id)}/reject`);
    expect(rejected.status).toBe(303);
    expect((await d.get(`/settings/scripts/${String(id)}`)).html).toContain("Rejected");
    expect(d.h.github.writes).toEqual([]);
  });

  it("answers 404 for a script proposal that does not exist", async () => {
    dashboard = await startDashboard();
    expect((await dashboard.get("/settings/scripts/99")).status).toBe(404);
    expect((await dashboard.post("/settings/scripts/99/approve")).status).toBe(404);
  });
});
