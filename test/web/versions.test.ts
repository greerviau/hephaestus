import { afterEach, describe, expect, it } from "vitest";
import type { Deploy } from "../../src/web/settings.js";
import { runningTask, startDashboard, type Dashboard, type DashboardOptions } from "./dashboard.js";

let dashboard: Dashboard | undefined;
const deployed: number[] = [];

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
  deployed.length = 0;
});

const deploy: Deploy = (id) => {
  deployed.push(id);
  return Promise.resolve({});
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function current(): Dashboard {
  if (dashboard === undefined) throw new Error("no dashboard started");
  return dashboard;
}

/** A dashboard whose v1 is deployed, with an improver proposal (v2) citing the running task's implement thread. */
async function withProposal(options: DashboardOptions = { deploy }): Promise<number> {
  dashboard = await startDashboard({ configRepo: "octo/hephaestus-config", ...options });
  runningTask(dashboard.h);
  const base = dashboard.store.current();
  if (base === undefined) throw new Error("no version");
  const document = structuredClone(base.document);
  document.roles.lead.persona = "Lead <briefly>.";
  const version = dashboard.store.createVersion({
    document,
    author: "improver",
    title: "Shorter lead briefs",
    message: "Briefs ran long, so the lead keeps them <short>.",
    parentId: base.id,
  });
  dashboard.h.db
    .prepare(
      "INSERT INTO version_evidence (version_id, environment_id, thread_id, note) VALUES (?, ?, ?, ?)",
    )
    .run(version.id, "w1", "t-impl", "The brief ran <long>");
  return version.id;
}

/** A starter skill an update brings, as a draft from Hephaestus. */
function starterSkill(): number {
  const base = current().store.current();
  if (base === undefined) throw new Error("no version");
  const document = structuredClone(base.document);
  document.skills["test-first"] = { "SKILL.md": "---\nname: test-first\n---\n" };
  return current().store.createVersion({
    document,
    author: "hephaestus",
    message: "Add the starter skill test-first",
    parentId: base.id,
  }).id;
}

function main(html: string): string {
  return html.slice(html.indexOf('<main id="main"'), html.indexOf("</main>"));
}

describe("Settings tabs", () => {
  it("run Factory, Models, Agents, Chat, Reports, Changes, Versions with what waits, and JSON, on every tab", async () => {
    await withProposal();

    for (const path of [
      "/settings",
      "/settings/chat",
      "/settings/reports",
      "/settings/changes",
      "/settings/versions",
    ]) {
      const { html } = await current().get(path);
      expect(html).toContain('<h1 id="page-title">Settings</h1>');
      const nav = /<nav class="tabs" aria-label="Settings sections">(.*?)<\/nav>/.exec(html)?.[1];
      expect(nav?.replace(' aria-current="page"', "")).toBe(
        '<a href="/settings">Factory</a><a href="/settings/models">Models</a><a href="/settings/agents">Agents</a><a href="/settings/chat">Chat</a><a href="/settings/reports">Reports</a><a href="/settings/changes">Changes</a><a href="/settings/versions">Versions<span class="n you">1</span></a><a href="/settings/json">JSON</a>',
      );
      expect(nav).toContain(`<a href="${path}" aria-current="page">`);
    }
  });

  it("names the config repo on Versions only, beside the deployed version", async () => {
    await withProposal();

    expect(main((await current().get("/settings")).html)).not.toContain("octo/hephaestus-config");
    const versions = main((await current().get("/settings/versions")).html);
    expect(versions).toContain(
      '<span class="k">config repo</span><code>octo/hephaestus-config</code>',
    );
    expect(versions).toContain('popovertarget="config-repo">Change</button>');
    expect(versions).toContain('<span class="k">deployed</span>v1');
  });
});

describe("Versions tab", () => {
  it("puts drafts under Waiting for you with Review, saying where each came from, then the rest under History", async () => {
    const id = await withProposal();
    const starter = starterSkill();
    const base = current().store.current();
    if (base === undefined) throw new Error("no version");
    const mine = current().store.createVersion({
      document: base.document,
      author: "owner",
      message: "Same again",
      parentId: base.id,
    });
    current().store.reject(mine.id);

    const html = main((await current().get("/settings/versions")).html);

    expect(html).toContain('<h2>Waiting for you<span class="n you">2</span></h2>');
    expect(html).toContain(
      `<a class="title" href="/settings/versions/${String(id)}">v${String(id)} Shorter lead briefs</a>`,
    );
    expect(html).toMatch(
      /nightly proposal &middot; <time [^>]*>[^<]*<\/time> &middot; 1 change, 1 evidence thread/,
    );
    expect(html).toMatch(
      /starter skill from an update &middot; <time [^>]*>[^<]*<\/time> &middot; 1 change</,
    );
    expect(html).toContain(
      `<a class="btn" href="/settings/versions/${String(starter)}">Review</a>`,
    );
    expect(html).toContain("<h2>History</h2>");
    expect(html.indexOf("<h2>History</h2>")).toBeLessThan(html.indexOf("v1 deploy"));
    expect(html).toMatch(/you &middot; <time/);
  });

  it("leaves Waiting for you out when nothing waits", async () => {
    dashboard = await startDashboard({ deploy });

    const html = main((await current().get("/settings/versions")).html);

    expect(html).not.toContain("Waiting for you");
    expect(html).toContain("<h2>History</h2>");
  });
});

describe("A waiting version's page", () => {
  it("puts Approve and deploy and Reject in a Waiting for you callout, then what it does, its changes, the config folded, and its evidence", async () => {
    const id = await withProposal();

    const { status, html } = await current().get(`/settings/versions/${String(id)}`);
    const page = main(html);

    expect(status).toBe(200);
    expect(page).toContain(`<h1 id="page-title">v${String(id)} Shorter lead briefs</h1>`);
    expect(html).toContain('<a href="/settings/versions">Versions</a>');
    expect(page).toMatch(/<span class="k">from<\/span>nightly proposal, <time/);
    expect(page).toContain('<span class="k">built on</span><a href="/settings/versions/1">v1</a>');
    const box = /<div class="box warn">(.*?)<\/div><\/div>/.exec(page)?.[1] ?? "";
    expect(box).toContain("Waiting for you");
    expect(box).toContain(`Approving deploys v${String(id)} to every worker.`);
    expect(box).toContain('popovertarget="approve-version">Approve and deploy</button>');
    expect(box).toContain('popovertarget="reject-version">Reject</button>');
    expect(page).toContain("<h2>What it does</h2>");
    expect(page).toContain("the lead keeps them &lt;short&gt;.");
    expect(page).toContain('<div class="ln add">+ Lead &lt;briefly&gt;.</div>');
    expect(page).toContain(`Show the whole config as v${String(id)} would deploy it`);
    expect(page).toContain('<h2>Evidence threads<span class="n">1</span></h2>');
    expect(page).toContain('<a class="row" href="/threads/w1/t-impl">');
    expect(page).toContain("The brief ran &lt;long&gt;");
    expect(page.indexOf("Waiting for you")).toBeLessThan(page.indexOf("What it does"));
  });

  it("approves and deploys from the callout", async () => {
    const id = await withProposal();

    const response = await current().post(`/settings/versions/${String(id)}/approve`);

    expect(response.headers.get("location")).toBe(`/settings/versions/${String(id)}`);
    expect(current().store.get(id).state).toBe("approved");
    expect(deployed).toEqual([id]);
  });

  it("says when a proposal cites no threads", async () => {
    const id = await withProposal();
    current().h.db.prepare("DELETE FROM version_evidence").run();

    const { html } = await current().get(`/settings/versions/${String(id)}`);

    expect(html).toContain("The proposal cites no threads.");
  });

  it("shows the store error and no actions when the store cannot be read", async () => {
    const id = await withProposal();
    current().h.db.close();

    for (const path of ["/settings/versions", `/settings/versions/${String(id)}`]) {
      const { html } = await current().get(path);
      expect(html).toContain("Hephaestus could not read its store");
      expect(html).not.toContain("/approve");
    }
  });
});

describe("A decided version's page", () => {
  it("puts Deploy again in the head and Revert in its menu for a deployed version", async () => {
    dashboard = await startDashboard({ deploy });
    const base = current().store.current();
    if (base === undefined) throw new Error("no version");
    const document = structuredClone(base.document);
    document.roles.lead.persona = "Lead carefully.";
    const version = current().store.createVersion({
      document,
      author: "owner",
      message: "Careful lead",
      parentId: base.id,
    });
    current().store.approve(version.id);
    current().store.markDeployed(version.id);

    const page = main((await current().get(`/settings/versions/${String(version.id)}`)).html);

    expect(page).toContain('popovertarget="deploy-version">Deploy again</button>');
    const menu = /<details class="menu"[^>]*>(.*?)<\/details>/.exec(page)?.[1] ?? "";
    expect(menu).toContain('popovertarget="revert-version">Revert to v1</button>');
    expect(page).toMatch(/<span class="k">by<\/span>you, <time/);
    expect(page).not.toContain("Waiting for you");
  });

  it("shows a rejected version read-only", async () => {
    const id = await withProposal();
    await current().post(`/settings/versions/${String(id)}/reject`);

    const page = main((await current().get(`/settings/versions/${String(id)}`)).html);

    expect(page).toContain("Rejected</span>");
    expect(page).toContain("<h2>What it did</h2>");
    expect(page).not.toContain("popovertarget");
    expect(page).not.toContain('<details class="menu"');
  });
});

describe("A proposal's title and text", () => {
  it("gives a proposal saved with only a long message a short title and keeps the message on its page", async () => {
    dashboard = await startDashboard({ deploy });
    const base = current().store.current();
    if (base === undefined) throw new Error("no version");
    const document = structuredClone(base.document);
    document.roles.lead.persona = "Name the files.";
    const long =
      "Add a rule to the lead persona that every brief names the exact files to touch, because three implement threads this week edited the wrong module and needed extra review rounds";
    const version = current().store.createVersion({
      document,
      author: "improver",
      message: long,
      parentId: base.id,
    });
    current().h.db.prepare("UPDATE config_versions SET title = '' WHERE id = ?").run(version.id);

    const list = main((await current().get("/settings/versions")).html);
    const title = /<a class="title" [^>]*>(v\d+ [^<]*)<\/a>/.exec(list)?.[1] ?? "";
    expect(title).toMatch(/^v\d+ Add a rule to the lead persona .*\.\.\.$/);
    expect(title.length).toBeLessThan(long.length / 2);
    expect(list).not.toContain("extra review rounds");

    const page = (await current().get(`/settings/versions/${String(version.id)}`)).html;
    expect(page).toContain(`<p class="desc">${long}</p>`);
  });

  it("shows no separate description when the message is the title", async () => {
    dashboard = await startDashboard({ deploy });
    const base = current().store.current();
    if (base === undefined) throw new Error("no version");
    const document = structuredClone(base.document);
    document.roles.lead.persona = "Short.";
    const version = current().store.createVersion({
      document,
      author: "improver",
      message: "Shorter lead briefs",
      parentId: base.id,
    });

    const { html } = await current().get(`/settings/versions/${String(version.id)}`);

    expect(html).not.toContain("What it does");
  });

  it("shows only the lines of a long text that changed", async () => {
    dashboard = await startDashboard({ deploy });
    const base = current().store.current();
    if (base === undefined) throw new Error("no version");
    const first = structuredClone(base.document);
    first.roles.lead.persona = "one\ntwo\nthree\nfour";
    const parent = current().store.createVersion({
      document: first,
      author: "owner",
      message: "lines",
      parentId: base.id,
    });
    const second = structuredClone(first);
    second.roles.lead.persona = "one\ntwo\n3 & 3\nfour";
    const version = current().store.createVersion({
      document: second,
      author: "improver",
      message: "Third line",
      parentId: parent.id,
    });

    const { html } = await current().get(`/settings/versions/${String(version.id)}`);

    expect(html).toContain(
      '<div class="ln ctx">  2 unchanged lines</div><div class="ln del">- three</div><div class="ln add">+ 3 &amp; 3</div><div class="ln ctx">  1 unchanged line</div>',
    );
  });
});

describe("Approving and rejecting a proposal", () => {
  it("answers an approval before the deploy finishes, and shows the deploy in the sidebar", async () => {
    const release = deferred();
    const id = await withProposal({
      deploy: (version) => {
        deployed.push(version);
        return release.promise.then(() => ({}));
      },
    });

    const response = await current().post(`/settings/versions/${String(id)}/approve`);

    expect(response.headers.get("location")).toBe(`/settings/versions/${String(id)}`);
    expect(current().store.get(id).state).toBe("approved");
    const during = (await current().get("/settings/versions")).html;
    expect(during).toContain(`Deploying v${String(id)}`);
    expect(during).toContain('data-live-seconds="3"');
    expect(main(during)).not.toContain("Waiting for you");
    expect(main(during)).toContain("Approved</span>");

    release.resolve();
    await current().deploysSettled();
    expect((await current().get("/settings/versions")).html).toContain(`Deployed v${String(id)}`);
  });

  it("shows a failed background deploy in the sidebar, without the error text", async () => {
    const id = await withProposal({
      deploy: () => Promise.reject(new Error("push failed: token ghp_secret")),
    });

    await current().post(`/settings/versions/${String(id)}/approve`);
    await current().deploysSettled();
    const { html } = await current().get("/settings/versions");

    expect(html).toContain(`v${String(id)} deploy failed`);
    expect(html).not.toContain("ghp_secret");
  });

  it("deploys once when approved twice, and gives no error", async () => {
    const release = deferred();
    const id = await withProposal({
      deploy: (version) => {
        deployed.push(version);
        return release.promise.then(() => ({}));
      },
    });

    const first = await current().post(`/settings/versions/${String(id)}/approve`);
    const second = await current().post(`/settings/versions/${String(id)}/approve`);

    expect(first.headers.get("location")).toBe(`/settings/versions/${String(id)}`);
    expect(second.headers.get("location")).toBe(`/settings/versions/${String(id)}`);
    release.resolve();
    await current().deploysSettled();
    expect(deployed).toEqual([id]);
  });

  it("never deploys a rejected proposal, and says why an approval after it is refused", async () => {
    const id = await withProposal();

    const rejected = await current().post(`/settings/versions/${String(id)}/reject`);
    const again = await current().post(`/settings/versions/${String(id)}/approve`);

    expect(rejected.headers.get("location")).toBe(`/settings/versions/${String(id)}`);
    expect(current().store.get(id).state).toBe("rejected");
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("only a draft can be approved");
    expect(deployed).toEqual([]);
  });
});

describe("Old proposal addresses", () => {
  it("send the owner to Versions and the version's page", async () => {
    const id = await withProposal();

    const moves: [string, string][] = [
      ["/proposals", "/settings/versions"],
      [`/proposals/${String(id)}`, `/settings/versions/${String(id)}`],
    ];
    for (const [from, to] of moves) {
      const response = await fetch(`${current().base}${from}`, {
        headers: { cookie: current().cookie },
        redirect: "manual",
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(to);
    }
  });
});
