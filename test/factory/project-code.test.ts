import { describe, expect, it } from "vitest";
import {
  MAX_FILE_CHARS,
  ProjectCode,
  type CodeContents,
  type ProjectCodeSource,
} from "../../src/factory/project-code.js";

/** A source with fixed files per repo; a folder is any prefix of a file's path. */
function source(
  files: Record<string, Record<string, string | Buffer>>,
  matches: Record<string, { path: string; fragments: string[] }[]> = {},
): ProjectCodeSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    contents: (repo, path) => {
      reads.push(`${repo}:${path}`);
      const repoFiles = files[repo];
      if (repoFiles === undefined) return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
      const found = repoFiles[path];
      if (found !== undefined) {
        return Promise.resolve<CodeContents>({
          type: "file",
          data: typeof found === "string" ? Buffer.from(found) : found,
        });
      }
      const prefix = path === "" ? "" : `${path}/`;
      const below = Object.keys(repoFiles).filter((name) => name.startsWith(prefix));
      if (below.length === 0) return Promise.resolve(undefined);
      const names = new Map<string, "file" | "dir">();
      for (const name of below) {
        const [head, ...rest] = name.slice(prefix.length).split("/");
        names.set(`${prefix}${head ?? ""}`, rest.length === 0 ? "file" : "dir");
      }
      return Promise.resolve<CodeContents>({
        type: "dir",
        entries: [...names].sort().map(([name, type]) => ({
          path: name,
          type,
          size: type === "file" ? Buffer.byteLength(repoFiles[name] ?? "") : 0,
        })),
      });
    },
    searchCode: (repo, query) => {
      reads.push(`${repo}?${query}`);
      return Promise.resolve(matches[repo] ?? []);
    },
  };
}

const APP = {
  "README.md": "# App\n",
  "src/merge.ts": "export function mergePolicy() {\n  return 'squash';\n}\n",
  "src/web/page.ts": "export const page = 1;\n",
};

function code(src: ProjectCodeSource, projects = ["octo/app"]): ProjectCode {
  return new ProjectCode(src, () => projects);
}

describe("ProjectCode", () => {
  it("lists a directory and reads a file on the default branch", async () => {
    const project = code(source({ "octo/app": APP }));
    expect(await project.list("octo/app")).toEqual({
      repo: "octo/app",
      path: "",
      entries: [
        { path: "README.md", type: "file", size: 6 },
        { path: "src", type: "dir" },
      ],
    });
    expect((await project.list("octo/app", "src/")).entries.map((entry) => entry.path)).toEqual([
      "src/merge.ts",
      "src/web",
    ]);
    expect(await project.read("octo/app", "/src/merge.ts")).toEqual({
      repo: "octo/app",
      path: "src/merge.ts",
      start_line: 1,
      end_line: 3,
      total_lines: 3,
      text: APP["src/merge.ts"],
      truncated: false,
    });
  });

  it("uses the config's spelling of the project", async () => {
    const project = code(source({ "Octo/App": APP }), ["Octo/App"]);
    expect((await project.read("octo/app", "README.md")).repo).toBe("Octo/App");
  });

  it("shortens a file over the limit with a notice and a line to read on from", async () => {
    const line = `${"x".repeat(99)}\n`;
    const long = line.repeat(Math.ceil((MAX_FILE_CHARS * 2.5) / line.length));
    const total = long.split("\n").length - 1;
    const project = code(source({ "octo/app": { "big.txt": long } }));

    const first = await project.read("octo/app", "big.txt");
    expect(first.truncated).toBe(true);
    expect(first.start_line).toBe(1);
    expect(first.next_start_line).toBe(first.end_line + 1);
    expect(first.text.length).toBeLessThan(MAX_FILE_CHARS + 200);
    expect(first.text).toContain(
      `[cut: lines 1-${String(first.end_line)} of ${String(total)} shown; read on with start_line ${String(first.end_line + 1)}]`,
    );

    let next = first;
    const seen = [first.text.split("\n[cut:")[0] ?? ""];
    while (next.next_start_line !== undefined) {
      next = await project.read("octo/app", "big.txt", next.next_start_line);
      seen.push(next.text.split("\n[cut:")[0] ?? "");
    }
    expect(next.truncated).toBe(false);
    expect(next.end_line).toBe(total);
    expect(seen.join("")).toBe(long);
  });

  it("cuts a single line over the limit and still moves on", async () => {
    const project = code(
      source({ "octo/app": { "min.js": `${"y".repeat(MAX_FILE_CHARS * 2)}\nend\n` } }),
    );
    const first = await project.read("octo/app", "min.js");
    expect(first.truncated).toBe(true);
    expect(first.next_start_line).toBe(2);
    expect(first.text).toContain("line 1 is longer than");
    expect((await project.read("octo/app", "min.js", 2)).text).toBe("end\n");
  });

  it("refuses a start_line past the end of the file", async () => {
    const project = code(source({ "octo/app": APP }));
    await expect(project.read("octo/app", "src/merge.ts", 9)).rejects.toThrow(
      "src/merge.ts has 3 lines; pass a start_line from 1 to 3.",
    );
  });

  it("searches the project's code and gives matching paths and lines", async () => {
    const src = source(
      { "octo/app": APP },
      {
        "octo/app": [
          {
            path: "src/merge.ts",
            fragments: ["// top\nexport function mergePolicy() {\n  return 'squash';"],
          },
        ],
      },
    );
    expect(await code(src).search("octo/app", "mergePolicy")).toEqual({
      repo: "octo/app",
      query: "mergePolicy",
      matches: [{ path: "src/merge.ts", lines: ["export function mergePolicy() {"] }],
    });
  });

  it("says plainly when the search finds nothing", async () => {
    const result = await code(source({ "octo/app": APP })).search("octo/app", "nothing-here");
    expect(result.matches).toEqual([]);
    expect(result.note).toMatch(/^No code on octo\/app's default branch matches "nothing-here"/);
  });

  it("refuses a repo that is not a factory project, before reading anything", async () => {
    const src = source({ "octo/app": APP, "octo/other": APP });
    const project = code(src);
    await expect(project.list("octo/other")).rejects.toThrow(
      "octo/other is not a factory project.",
    );
    await expect(project.read("octo/other", "README.md")).rejects.toThrow(
      "is not a factory project",
    );
    await expect(project.search("octo/other", "x")).rejects.toThrow("is not a factory project");
    expect(src.reads).toEqual([]);
  });

  it("refuses a path that climbs out of the repo", async () => {
    const src = source({ "octo/app": APP });
    for (const path of ["../other/contents/x", "src/../../x", "src/./merge.ts", "src//merge.ts"]) {
      await expect(code(src).read("octo/app", path)).rejects.toThrow(/is not a path in the repo/);
    }
    expect(src.reads).toEqual([]);
  });

  it("gives a clear error for a missing path and an unreadable repo", async () => {
    const project = code(source({ "octo/app": APP }, {}), ["octo/app", "octo/gone"]);
    await expect(project.read("octo/app", "src/nope.ts")).rejects.toThrow(
      "src/nope.ts does not exist on octo/app's default branch.",
    );
    await expect(project.list("octo/app", "nope")).rejects.toThrow(
      "nope does not exist on octo/app's default branch.",
    );
    await expect(code(source({ "octo/app": {} })).list("octo/app")).rejects.toThrow(
      "octo/app has no files on its default branch.",
    );
    await expect(project.list("octo/gone")).rejects.toThrow(
      "Could not read octo/gone from GitHub: gh: Not Found (HTTP 404)",
    );
  });

  it("says to list a directory and to read a file when given the other", async () => {
    const project = code(source({ "octo/app": APP }));
    await expect(project.read("octo/app", "src")).rejects.toThrow(
      "src is a directory; list it with list_project_files.",
    );
    await expect(project.list("octo/app", "src/merge.ts")).rejects.toThrow(
      "src/merge.ts is a file; read it with read_project_file.",
    );
  });

  it("does not show a binary file as text", async () => {
    const project = code(
      source({ "octo/app": { "logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) } }),
    );
    await expect(project.read("octo/app", "logo.png")).rejects.toThrow(
      "logo.png is a binary file of 7 bytes and cannot be shown as text.",
    );
  });
});
