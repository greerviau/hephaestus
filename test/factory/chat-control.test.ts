import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/config/store.js";
import { CONFIRMATION_TTL_MS, CONTROL_TOOLS } from "../../src/factory/chat-control-tools.js";
import { FactoryMcp } from "../../src/factory/mcp.js";
import { deployConfig, sampleConfig } from "../config/fixtures.js";
import { harness, type Harness } from "./harness.js";

const TOKENS = {
  communicator: "communicator-token",
  lead: "lead-token",
  improver: "improver-token",
};

let server: Server | undefined;
const clock = { now: Date.parse("2026-11-27T10:00:00Z") };

afterEach(async () => {
  const running = server;
  if (running) await new Promise((resolve) => running.close(resolve));
  server = undefined;
});

async function start(): Promise<{ h: Harness; mcp: FactoryMcp; c: Client; as: typeof client }> {
  const h = harness();
  const store = new ConfigStore(h.db);
  deployConfig(store, sampleConfig());
  const mcp = new FactoryMcp({
    db: h.db,
    tasks: h.tasks,
    intake: h.intake,
    pipeline: h.pipeline,
    store,
    events: h.events,
    now: () => new Date(clock.now),
    tokens: () => TOKENS,
  });
  server = mcp.listen(0);
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  urlOf = url;
  return { h, mcp, c: await client(TOKENS.communicator), as: client };
}

let urlOf = "";

async function client(token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(urlOf), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const result = new Client({ name: "test", version: "1" });
  await result.connect(transport);
  return result;
}

interface Called {
  isError: boolean;
  body: Record<string, unknown>;
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<Called> {
  const result = (await c.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  const raw = result.content[0]?.text ?? "{}";
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    body = { error: raw };
  }
  return { isError: result.isError === true, body };
}

/** Describes the action, then confirms it as the person would, and returns the confirmed call. */
async function confirmed(c: Client, name: string, args: Record<string, unknown>): Promise<Called> {
  const asked = await call(c, name, args);
  expect(asked.isError).toBe(false);
  expect(asked.body.done).toBe(false);
  return call(c, name, {
    ...args,
    confirmation_id: asked.body.confirmation_id,
    confirmation: "Yes, do it.",
  });
}

/** A task the engineer had a question on, handed to the owner. */
async function askedOwner(h: Harness): Promise<number> {
  h.github.issues.set(5, { number: 5, title: "t", body: "b", author: "o", state: "OPEN" });
  const id = h.tasks.create({ repo: "octo/app", issueNumber: 5, title: "t" }).id;
  await h.pipeline.queue(id, "Do it");
  h.finish("t1", "", "waiting");
  await h.pipeline.tick();
  await h.pipeline.escalateToOwner(id, "Which format?");
  return id;
}

/** An issue opened outside Hephaestus, which waits for the owner. */
async function heldIssue(h: Harness, number = 42): Promise<void> {
  h.github.issues.set(number, {
    number,
    title: "Outside idea",
    body: "",
    author: "someone",
    state: "OPEN",
  });
  await h.intake.poll();
  expect(h.intake.issue("octo/app", number)?.state).toBe("awaiting-owner");
}

describe("controlling the factory from chat", () => {
  it("pauses and resumes the factory after the person confirms, and get_status shows it", async () => {
    const { h, c } = await start();

    const asked = await call(c, "pause_factory", {});
    expect(asked.body.done).toBe(false);
    expect(asked.body.action).toBe(
      "Pause the factory: no factory thread starts or resumes, and no task planning, scheduled audit, Triage suggestion, self-improvement run, or worker check starts, until it is resumed. Running work finishes.",
    );
    expect(h.pipeline.pause.paused()).toBe(false);

    const paused = await call(c, "pause_factory", {
      confirmation_id: asked.body.confirmation_id,
      confirmation: "Yes, pause it.",
    });
    expect(paused.body).toMatchObject({ done: true, result: { paused: true } });
    expect((await call(c, "get_status", {})).body.paused).toBe(true);

    const resume = await call(c, "resume_factory", {});
    expect(resume.body.action).toBe(
      "Resume the factory: tasks start and resume as caps allow, and task planning, audits, Triage suggestions, self-improvement runs, and worker checks run again. A project paused on its own stays paused.",
    );
    expect((await confirmed(c, "resume_factory", {})).body).toMatchObject({
      result: { paused: false },
    });
    expect((await call(c, "get_status", {})).body.paused).toBe(false);
    await c.close();
  });

  it("pauses and resumes one project by repo, apart from the factory's own pause", async () => {
    const { h, c } = await start();

    const asked = await call(c, "pause_factory", { repo: "OCTO/app" });
    expect(asked.body.action).toBe(
      "Pause the project octo/app: no factory thread starts or resumes for its tasks, and none of its task planning, scheduled audits, or Triage suggestions start, until it is resumed. Running work finishes, and other projects keep running.",
    );
    expect(h.pipeline.pause.pausedProjects()).toEqual([]);
    // A confirmation for the project's pause does not pause the whole factory.
    const wrong = await call(c, "pause_factory", {
      confirmation_id: asked.body.confirmation_id,
      confirmation: "ok",
    });
    expect(wrong.isError).toBe(true);
    expect(h.pipeline.pause.paused()).toBe(false);

    expect((await confirmed(c, "pause_factory", { repo: "octo/app" })).body).toMatchObject({
      done: true,
      result: { paused: false, paused_projects: ["octo/app"] },
    });
    const status = (await call(c, "get_status", {})).body;
    expect(status).toMatchObject({ paused: false, paused_projects: ["octo/app"] });
    expect(status.projects).toEqual([expect.objectContaining({ repo: "octo/app", paused: true })]);

    // Resuming the factory leaves the project's own pause in place.
    await confirmed(c, "pause_factory", {});
    expect((await confirmed(c, "resume_factory", {})).body).toMatchObject({
      result: { paused: false, paused_projects: ["octo/app"] },
    });
    expect((await confirmed(c, "resume_factory", { repo: "octo/app" })).body).toMatchObject({
      result: { paused: false, paused_projects: [] },
    });
    expect((await call(c, "get_status", {})).body.projects).toEqual([
      expect.objectContaining({ repo: "octo/app", paused: false }),
    ]);
    await c.close();
  });

  it("refuses to pause or resume a repo that is not a factory project, and changes nothing", async () => {
    const { h, c } = await start();
    for (const name of ["pause_factory", "resume_factory"]) {
      const refused = await call(c, name, { repo: "octo/elsewhere" });
      expect(refused.isError).toBe(true);
      expect(String(refused.body.error)).toMatch(/octo\/elsewhere is not a factory project/);
    }
    expect(h.pipeline.pause.paused()).toBe(false);
    expect(h.pipeline.pause.pausedProjects()).toEqual([]);
    await c.close();
  });

  it("acts on nothing until the person confirms that very action", async () => {
    const { h, c, mcp } = await start();
    const asked = await call(c, "pause_factory", {});
    const id = asked.body.confirmation_id;

    const unquoted = await call(c, "pause_factory", { confirmation_id: id });
    expect(unquoted.isError).toBe(true);
    expect(String(unquoted.body.error)).toMatch(/Quote the person's message/);

    const madeUp = await call(c, "pause_factory", { confirmation_id: "abc", confirmation: "ok" });
    expect(madeUp.isError).toBe(true);
    expect(String(madeUp.body.error)).toMatch(/not for this action/);

    const other = await call(c, "resume_factory", { confirmation_id: id, confirmation: "ok" });
    expect(other.isError).toBe(true);
    // A refused confirmation is used up, so the pause it was for needs a new one.
    const used = await call(c, "pause_factory", { confirmation_id: id, confirmation: "ok" });
    expect(used.isError).toBe(true);

    const late = await call(c, "pause_factory", {});
    clock.now += CONFIRMATION_TTL_MS;
    const expired = await call(c, "pause_factory", {
      confirmation_id: late.body.confirmation_id,
      confirmation: "ok",
    });
    expect(expired.isError).toBe(true);

    expect(h.pipeline.pause.paused()).toBe(false);
    expect(mcp.calls()[0]).toMatchObject({ tool: "pause_factory", ok: false });
    await c.close();
  });

  it("will not confirm a task action for a different task than the one described", async () => {
    const { h, c } = await start();
    const one = h.tasks.create({ repo: "octo/app", issueNumber: 1, title: "One" }).id;
    const two = h.tasks.create({ repo: "octo/app", issueNumber: 2, title: "Two" }).id;
    const asked = await call(c, "cancel_task", { task_id: one, reason: "not needed" });

    const swapped = await call(c, "cancel_task", {
      task_id: two,
      reason: "not needed",
      confirmation_id: asked.body.confirmation_id,
      confirmation: "Yes.",
    });

    expect(swapped.isError).toBe(true);
    expect(h.tasks.get(one).stage).toBe("Admitted");
    expect(h.tasks.get(two).stage).toBe("Admitted");
    await c.close();
  });

  it("retries a task that waits on the owner, as Send to lead does on the dashboard", async () => {
    const { h, c } = await start();
    const id = await askedOwner(h);

    const asked = await call(c, "retry_task", { task_id: id, note: "Use JSON." });
    expect(String(asked.body.action)).toContain(`task ${String(id)}`);
    expect(h.tasks.get(id).escalatedTo).toBe("owner");

    const retried = await call(c, "retry_task", {
      task_id: id,
      note: "Use JSON.",
      confirmation_id: asked.body.confirmation_id,
      confirmation: "Yes, retry it.",
    });

    expect(retried.isError).toBe(false);
    expect(retried.body.result).toMatchObject({
      task_id: id,
      stage: "Escalated",
      reason: "Use JSON.",
    });
    expect(h.tasks.get(id)).toMatchObject({ escalatedTo: "lead", reason: "Use JSON." });
    expect(h.tasks.events(id).at(-1)).toMatchObject({
      kind: "escalated:lead",
      detail: "Use JSON.",
    });
    await c.close();
  });

  it("refuses a stale confirmation when the task changed without changing stage", async () => {
    const { h, c } = await start();
    const id = await askedOwner(h);
    const retry = await call(c, "retry_task", { task_id: id, note: "Use JSON." });
    const cancel = await call(c, "cancel_task", { task_id: id, reason: "Not needed." });
    // A new question for the owner, while the task stays Escalated with the owner.
    await h.pipeline.escalateToOwner(id, "Which encoding?");
    const before = h.tasks.get(id);
    expect(before).toMatchObject({ stage: "Escalated", escalatedTo: "owner" });
    const dashboard = await h.pipeline
      .sendToLead(id, "Use JSON.", String(before.version - 1))
      .catch((error: unknown) => error as Error);

    const retried = await call(c, "retry_task", {
      task_id: id,
      note: "Use JSON.",
      confirmation_id: retry.body.confirmation_id,
      confirmation: "Yes.",
    });
    const cancelled = await call(c, "cancel_task", {
      task_id: id,
      reason: "Not needed.",
      confirmation_id: cancel.body.confirmation_id,
      confirmation: "Yes.",
    });

    expect(retried.isError).toBe(true);
    expect(retried.body.error).toBe((dashboard as Error).message);
    expect(retried.body.error).toBe(`Task ${String(id)} changed since the page was loaded.`);
    expect(cancelled.isError).toBe(true);
    expect(cancelled.body.error).toBe(`Task ${String(id)} changed since the page was loaded.`);
    expect(h.tasks.get(id)).toMatchObject({
      stage: "Escalated",
      escalatedTo: "owner",
      reason: "Which encoding?",
    });
    await c.close();
  });

  it("refuses to retry a task that does not wait on the owner, with the dashboard's reason", async () => {
    const { h, c } = await start();
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 3, title: "Fresh" }).id;

    const refused = await confirmed(c, "retry_task", { task_id: id, note: "Again" });

    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe(`Task ${String(id)} is not waiting for the owner.`);
    expect(JSON.stringify(refused.body)).not.toMatch(/\b(lead|communicator|improver)\b/i);
    await c.close();
  });

  it("cancels a task, which is abandoned as the dashboard's Abandon leaves it", async () => {
    const { h, c } = await start();
    const id = await askedOwner(h);

    const cancelled = await confirmed(c, "cancel_task", { task_id: id, reason: "Not needed." });

    expect(cancelled.body.result).toMatchObject({
      task_id: id,
      stage: "Abandoned",
      reason: "The owner abandoned it: Not needed.",
    });
    expect(h.tasks.get(id).stage).toBe("Abandoned");
    await c.close();
  });

  it("refuses to cancel a Done task with the reason the dashboard's abandon gives, before asking", async () => {
    const { h, c, mcp } = await start();
    const id = h.tasks.create({ repo: "octo/app", issueNumber: 4, title: "Shipped" }).id;
    h.tasks.transition(id, "Queued", "queued");
    h.tasks.transition(id, "Implementing", "started");
    h.tasks.transition(id, "Done", "merged");
    const dashboard = await h.pipeline.abandon(id, "x").catch((error: unknown) => error as Error);

    const refused = await call(c, "cancel_task", { task_id: id, reason: "Undo it." });

    expect(refused.isError).toBe(true);
    expect(refused.body.error).toBe((dashboard as Error).message);
    expect(refused.body.error).toBe(`Task ${String(id)} cannot move from Done to Abandoned.`);
    expect(refused.body.confirmation_id).toBeUndefined();
    expect(mcp.calls()[0]).toMatchObject({ tool: "cancel_task", ok: false });
    expect(h.tasks.get(id).stage).toBe("Done");
    await c.close();
  });

  it("admits a held issue by its number, which gets a task", async () => {
    const { h, c } = await start();
    await heldIssue(h);

    const admitted = await confirmed(c, "admit_issue", { repo: "octo/app", issue_number: 42 });

    expect(admitted.isError).toBe(false);
    expect(admitted.body.result).toMatchObject({ issue: 42, stage: "Admitted" });
    const issue = h.intake.issue("octo/app", 42);
    expect(issue?.state).toBe("admitted");
    expect(issue?.taskId).toBe((admitted.body.result as { task_id: number }).task_id);
    await c.close();
  });

  it("admits a container issue, which gets no task, and names the tasks under it", async () => {
    const { h, c } = await start();
    h.github.add({ number: 40, title: "Epic" });
    h.github.add({ number: 41, title: "Part", parent: 40 });
    await h.intake.poll();

    const asked = await call(c, "admit_issue", { repo: "octo/app", issue_number: 40 });
    expect(String(asked.body.action)).toContain("no task of its own");
    const admitted = await confirmed(c, "admit_issue", { repo: "octo/app", issue_number: 40 });
    expect(admitted.body.result).toMatchObject({
      issue: 40,
      container_issue: true,
      tasks: [{ issue: 41, stage: "Admitted" }],
    });
    expect(h.intake.issue("octo/app", 40)?.taskId).toBeNull();
    await c.close();
  });

  it("rejects a held issue by its number, and refuses one that no longer waits", async () => {
    const { h, c } = await start();
    await heldIssue(h);

    const asked = await call(c, "reject_issue", { repo: "octo/app", issue_number: 42 });
    expect(String(asked.body.action)).toContain('octo/app#42 "Outside idea"');
    const rejected = await call(c, "reject_issue", {
      repo: "octo/app",
      issue_number: 42,
      confirmation_id: asked.body.confirmation_id,
      confirmation: "Yes, drop it.",
    });
    expect(rejected.body).toMatchObject({ done: true, result: { state: "rejected" } });
    expect(h.intake.issue("octo/app", 42)?.state).toBe("rejected");

    const again = await confirmed(c, "reject_issue", { repo: "octo/app", issue_number: 42 });
    expect(again.isError).toBe(true);
    expect(again.body.error).toBe("octo/app#42 is not waiting for you.");
    const admit = await confirmed(c, "admit_issue", { repo: "octo/app", issue_number: 42 });
    expect(admit.isError).toBe(true);
    expect(admit.body.error).toBe("octo/app#42 is rejected, not waiting for you.");
    await c.close();
  });

  it("is offered only to the chat agent that acts for the owner", async () => {
    const { h, c, as, mcp } = await start();
    await c.close();
    for (const token of [TOKENS.lead, TOKENS.improver]) {
      const other = await as(token);
      const names = (await other.listTools()).tools.map((tool) => tool.name);
      for (const { name } of CONTROL_TOOLS) expect(names).not.toContain(name);
      const refused = await call(other, "pause_factory", {});
      expect(refused.isError).toBe(true);
      await other.close();
    }
    expect(mcp.calls()[0]).toMatchObject({ tool: "pause_factory", ok: false });
    expect(h.pipeline.pause.paused()).toBe(false);
    const owner = await as(TOKENS.communicator);
    const names = (await owner.listTools()).tools.map((tool) => tool.name);
    for (const { name } of CONTROL_TOOLS) expect(names).toContain(name);
    await owner.close();
  });
});
