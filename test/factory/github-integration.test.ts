import { describe, expect, it } from "vitest";
import { GitHub, type OpenIssue } from "../../src/factory/github.js";
import { commandRunner } from "../../src/workers/config-repo.js";

/**
 * Runs against GitHub through the signed-in gh CLI, in a test repo the gh account can delete
 * issues in. Set HEPHAESTUS_GITHUB_INTEGRATION=1 and HEPHAESTUS_GITHUB_REPO=<owner/name> to run
 * it. It files its own issues and deletes them at the end.
 */
const repo = process.env.HEPHAESTUS_GITHUB_REPO;
const enabled = process.env.HEPHAESTUS_GITHUB_INTEGRATION === "1" && repo !== undefined;
const gh = process.env.HEPHAESTUS_GH_BIN ?? "gh";

async function graphql(query: string, variables: Record<string, string>): Promise<unknown> {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [name, value] of Object.entries(variables)) args.push("-f", `${name}=${value}`);
  return JSON.parse(await commandRunner(gh, args)) as unknown;
}

async function nodeId(number: number): Promise<string> {
  return (
    await commandRunner(gh, [
      "api",
      `repos/${repo ?? ""}/issues/${String(number)}`,
      "--jq",
      ".node_id",
    ])
  ).trim();
}

describe.runIf(enabled)("GitHub integration", () => {
  it(
    "reads a three-level tree and a blocked-by link from the open issues",
    { timeout: 180_000 },
    async () => {
      const github = new GitHub(gh);
      const target = repo ?? "";
      const stamp = new Date().toISOString();
      const created: number[] = [];
      let failure: Error | undefined;
      try {
        for (const level of ["top", "middle", "leaf", "blocker"]) {
          created.push(
            await github.createIssue(
              target,
              `Hephaestus integration ${level} ${stamp}`,
              "Created by the Hephaestus integration test, which deletes it.",
            ),
          );
        }
        const [top = 0, middle = 0, leaf = 0, blocker = 0] = created;
        const ids = new Map<number, string>();
        for (const number of created) ids.set(number, await nodeId(number));
        const id = (number: number): string => ids.get(number) ?? "";
        const attach =
          "mutation($issue: ID!, $sub: ID!) { addSubIssue(input: {issueId: $issue, subIssueId: $sub}) { issue { number } } }";
        await graphql(attach, { issue: id(top), sub: id(middle) });
        await graphql(attach, { issue: id(middle), sub: id(leaf) });
        await graphql(
          "mutation($issue: ID!, $blocker: ID!) { addBlockedBy(input: {issueId: $issue, blockingIssueId: $blocker}) { issue { number } } }",
          { issue: id(leaf), blocker: id(blocker) },
        );

        // GitHub's sub-issue counts lag a few seconds behind writes.
        let open: OpenIssue[] = [];
        const found = (number: number): OpenIssue | undefined =>
          open.find((issue) => issue.number === number);
        for (let attempt = 0; attempt < 12; attempt++) {
          open = await github.openIssues(target);
          if (found(top)?.container === true && found(middle)?.container === true) break;
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
        const same = (ref: { repo: string } | null | undefined): string | undefined =>
          ref?.repo.toLowerCase();
        expect(found(top)).toMatchObject({ parent: null, container: true });
        expect(found(middle)).toMatchObject({
          parent: { number: top },
          container: true,
        });
        expect(same(found(middle)?.parent)).toBe(target.toLowerCase());
        expect(found(leaf)).toMatchObject({ parent: { number: middle }, container: false });
        expect(found(leaf)?.blockedBy).toMatchObject([{ number: blocker, state: "OPEN" }]);
        expect(same(found(leaf)?.blockedBy[0])).toBe(target.toLowerCase());
        expect(found(blocker)?.blockedBy).toEqual([]);
      } catch (error) {
        failure =
          error instanceof Error
            ? error
            : new Error("The integration test failed", { cause: error });
      }
      // Every issue is tried, and the test fails if any is left behind on GitHub.
      const left: number[] = [];
      for (const number of [...created].reverse()) {
        try {
          await graphql(
            "mutation($id: ID!) { deleteIssue(input: {issueId: $id}) { clientMutationId } }",
            { id: await nodeId(number) },
          );
        } catch (error) {
          console.error(`Deleting ${target}#${String(number)} failed`, error);
          left.push(number);
        }
      }
      if (failure !== undefined) throw failure;
      if (left.length > 0) {
        throw new Error(`Delete these test issues by hand: ${left.map(String).join(", ")}`);
      }
    },
  );
});
